#import "companion-overlay.h"

#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreText/CoreText.h>
#import <Metal/Metal.h>
#import <QuartzCore/QuartzCore.h>
#import <CoreVideo/CoreVideo.h>
#import <IOSurface/IOSurface.h>
#import <mach/mach.h>
#import <malloc/malloc.h>
#import <mach-o/getsect.h>
#import <mach-o/ldsyms.h>
#import <simd/simd.h>
#import <math.h>
#import <stdatomic.h>

// ---------------------------------------------------------------------------
// Shared GPU uniform structs matching companion-shaders.metal byte-for-byte
// ---------------------------------------------------------------------------

typedef struct {
    simd_float2 resolution;
    float time;
    float audioLevel;
    simd_float4 primaryColor;
    simd_float4 accentColor;
    float cornerRadius;
    float darkTheme;
    float reducedMotion;
    float phaseCode;
    float bars[12];
    float glassBackdrop;
    float submitPulse;
    float headerHeight;
    float _pad0;
} KlausHaloUniforms;

typedef struct {
    simd_float2 resolution;
    simd_float2 pointerPos;
    simd_float2 velocity;
    float time;
    float rippleProgress;
    simd_float4 primaryColor;
    simd_float4 accentColor;
    float styleCode;
    float phaseCode;
    float darkTheme;
    float reducedMotion;
} KlausMotionBlurUniforms;

typedef struct {
    simd_float2 p0;
    simd_float2 p1;
    simd_float4 color;
    float width;
    float opacity;
    float kind;
    float fade;
} KlausInkSegmentGPU;

typedef struct {
    simd_float2 resolution;
    float time;
    float segmentCount;
    float reducedMotion;
    float darkTheme;
    simd_float2 _pad;
} KlausInkUniforms;

typedef struct {
    simd_float2 resolution;
    float foldProgress;
    float time;
    float darkTheme;
    float reducedMotion;
    simd_float4 accentColor;
} KlausReceiptUniforms;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

static KlausOverlayEventEmitter gOverlayEventEmitter = nil;
static _Atomic BOOL gIslandVisibleAtomic = NO;
static _Atomic BOOL gIslandInputFocusedAtomic = NO;
static const CGFloat kKlausIslandShadowPad = 14.0;

static void EmitOverlayEvent(NSDictionary *payload) {
    KlausOverlayEventEmitter emitter = gOverlayEventEmitter;
    if (emitter && payload) emitter(payload);
}

static uint64_t CurrentResidentRssBytes(void) {
    struct mach_task_basic_info info;
    mach_msg_type_number_t count = MACH_TASK_BASIC_INFO_COUNT;
    if (task_info(mach_task_self(), MACH_TASK_BASIC_INFO, (task_info_t)&info, &count) == KERN_SUCCESS) {
        return (uint64_t)info.resident_size;
    }
    return 0;
}

static uint64_t CurrentPhysFootprintBytes(void) {
    task_vm_info_data_t vmInfo;
    mach_msg_type_number_t count = TASK_VM_INFO_COUNT;
    if (task_info(mach_task_self(), TASK_VM_INFO, (task_info_t)&vmInfo, &count) == KERN_SUCCESS) {
        return (uint64_t)vmInfo.phys_footprint;
    }
    return 0;
}

static BOOL IsDarkThemeForPreference(NSString *pref) {
    if ([pref isEqualToString:@"dark"]) return YES;
    if ([pref isEqualToString:@"light"]) return NO;
    CFTypeRef val = CFPreferencesCopyAppValue(CFSTR("AppleInterfaceStyle"), kCFPreferencesAnyApplication);
    BOOL isDark = NO;
    if (val) {
        if (CFGetTypeID(val) == CFStringGetTypeID()) {
            isDark = (CFStringCompare((CFStringRef)val, CFSTR("Dark"), kCFCompareCaseInsensitive) == kCFCompareEqualTo);
        }
        CFRelease(val);
    }
    return isDark;
}

static BOOL EffectiveReducedMotion(id overrideVal) {
    if ([overrideVal isKindOfClass:NSNumber.class]) {
        return [overrideVal boolValue];
    }
    Boolean valid = false;
    Boolean reduce = CFPreferencesGetAppBooleanValue(CFSTR("reduceMotion"), CFSTR("com.apple.universalaccess"), &valid);
    return valid && reduce;
}

static simd_float4 ParseHexColor(NSString *hex, simd_float4 fallback) {
    if (![hex isKindOfClass:NSString.class] || hex.length == 0) return fallback;
    NSString *clean = [hex stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if ([clean hasPrefix:@"#"]) clean = [clean substringFromIndex:1];
    unsigned int rgb = 0;
    if (clean.length == 6 && [[NSScanner scannerWithString:clean] scanHexInt:&rgb]) {
        return simd_make_float4(
            ((rgb >> 16) & 0xFF) / 255.0f,
            ((rgb >> 8) & 0xFF) / 255.0f,
            (rgb & 0xFF) / 255.0f,
            1.0f
        );
    }
    return fallback;
}

static NSData * _Nullable LoadEmbeddedMetallibData(void) {
    unsigned long size = 0;
    const uint8_t *bytes = getsectiondata(&_mh_execute_header, "__TEXT", "__companion_mlb", &size);
    if (!bytes || size == 0) return nil;
    return [NSData dataWithBytes:bytes length:(NSUInteger)size];
}

static NSString * _Nullable LoadEmbeddedMetalSource(void) {
    unsigned long size = 0;
    const uint8_t *bytes = getsectiondata(&_mh_execute_header, "__TEXT", "__companion_msl", &size);
    if (!bytes || size == 0) return nil;
    return [[NSString alloc] initWithBytes:bytes length:(NSUInteger)size encoding:NSUTF8StringEncoding];
}

static NSString * _Nullable KlausClassifyConfirmKeyEvent(unsigned short keyCode, NSEventModifierFlags modifiers, BOOL isRepeat) {
    if (isRepeat) return nil;
    NSEventModifierFlags activeMods = modifiers & NSEventModifierFlagDeviceIndependentFlagsMask;
    if (activeMods != 0) return nil;
    if (keyCode == 48) return @"allow"; // Pure Tab
    if (keyCode == 53) return @"deny";  // Pure Escape
    return nil;
}

static NSScreen * _Nullable PrimaryGlobalScreen(void) {
    // macOS CG global top-left coordinates are always anchored to screens.firstObject.
    return NSScreen.screens.firstObject ?: NSScreen.mainScreen;
}

static NSSize MaxGuideBoundsForTopLeftCenter(CGFloat cx, CGFloat cy) {
    NSScreen *primary = PrimaryGlobalScreen();
    CGFloat primaryMaxY = primary ? NSMaxY(primary.frame) : 900.0;
    NSPoint cocoaCenter = NSMakePoint(cx, primaryMaxY - cy);
    NSRect unionFrame = NSZeroRect;
    for (NSScreen *scr in NSScreen.screens) {
        NSRect f = scr.frame;
        if (NSPointInRect(cocoaCenter, f)) {
            return f.size;
        }
        unionFrame = NSIsEmptyRect(unionFrame) ? f : NSUnionRect(unionFrame, f);
    }
    if (!NSIsEmptyRect(unionFrame)) return unionFrame.size;
    return primary ? primary.frame.size : NSMakeSize(1440.0, 900.0);
}

static NSArray * _Nullable KlausBackdropFilters(double radius) {
    if (radius <= 0.0) return nil;
    static NSMutableDictionary<NSNumber *, NSArray *> *cache = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ cache = [NSMutableDictionary dictionary]; });
    NSNumber *key = @((int)llround(radius));
    NSArray *cached = cache[key];
    if (cached) return cached;
    Class filterCls = NSClassFromString(@"CAFilter");
    if (!filterCls) return nil;
    SEL filterSel = NSSelectorFromString(@"filterWithType:");
    if (![filterCls respondsToSelector:filterSel]) return nil;
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Warc-performSelector-leaks"
    id blur = [filterCls performSelector:filterSel withObject:@"gaussianBlur"];
    id sat = [filterCls performSelector:filterSel withObject:@"colorSaturate"];
#pragma clang diagnostic pop
    if (!blur) return nil;
    @try {
        [blur setValue:@(radius) forKey:@"inputRadius"];
        [blur setValue:@YES forKey:@"inputNormalizeEdges"];
        NSArray *filters = nil;
        if (sat) {
            [sat setValue:@1.36 forKey:@"inputAmount"];
            filters = @[blur, sat];
        } else {
            filters = @[blur];
        }
        cache[key] = filters;
        return filters;
    } @catch (NSException *ignored) {
        (void)ignored;
        return nil;
    }
}

static CALayer * _Nullable KlausCreateBackdropLayer(CGRect frame, CGFloat radius) {
    Class backdropCls = NSClassFromString(@"CABackdropLayer");
    if (!backdropCls) return nil;
    CALayer *bd = [[backdropCls alloc] init];
    if (![bd isKindOfClass:CALayer.class]) return nil;
    bd.frame = frame;
    bd.cornerRadius = radius;
    bd.cornerCurve = kCACornerCurveContinuous;
    bd.masksToBounds = YES;
    @try {
        if ([bd respondsToSelector:NSSelectorFromString(@"setWindowServerAware:")]) {
            [bd setValue:@YES forKey:@"windowServerAware"];
        }
        if ([bd respondsToSelector:NSSelectorFromString(@"setAllowsInPlaceFiltering:")]) {
            [bd setValue:@NO forKey:@"allowsInPlaceFiltering"];
        }
    } @catch (NSException *ignored) {
        (void)ignored;
    }
    return bd;
}

static BOOL KlausSetBackdropActive(CALayer * _Nullable backdrop, BOOL active, double radius) {
    if (!backdrop) return NO;
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    if (active) {
        NSArray *filters = KlausBackdropFilters(radius);
        backdrop.filters = filters;
        backdrop.hidden = (filters == nil);
    } else {
        backdrop.filters = nil;
        backdrop.hidden = YES;
    }
    [CATransaction commit];
    return active && !backdrop.hidden;
}

static void KlausHideOverlayPanel(NSPanel * _Nullable panel) {
    if (!panel) return;
    panel.ignoresMouseEvents = YES;
    if (panel.alphaValue != 0.0) {
        panel.alphaValue = 0.0;
    }
}

static void KlausShowOverlayPanel(NSPanel * _Nullable panel, BOOL clickThrough) {
    if (!panel) return;
    panel.ignoresMouseEvents = clickThrough;
    BOOL firstOrder = !panel.isVisible;
    if (panel.alphaValue != 1.0) {
        panel.alphaValue = 1.0;
    }
    if (firstOrder) {
        [panel orderFrontRegardless];
    }
}

static void ConfigureNonActivatingPanel(NSPanel *panel, BOOL clickThrough, BOOL captureVisible) {
    panel.opaque = NO;
    panel.backgroundColor = [NSColor clearColor];
    panel.hasShadow = NO;
    panel.hidesOnDeactivate = NO;
    panel.floatingPanel = YES;
    panel.becomesKeyOnlyIfNeeded = YES;
    panel.ignoresMouseEvents = clickThrough;
    panel.sharingType = captureVisible ? NSWindowSharingReadOnly : NSWindowSharingNone;
    panel.level = clickThrough ? (NSScreenSaverWindowLevel - 1) : NSFloatingWindowLevel;
    panel.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces
        | NSWindowCollectionBehaviorFullScreenAuxiliary
        | NSWindowCollectionBehaviorStationary
        | NSWindowCollectionBehaviorIgnoresCycle;
}

static CGRect ScreenRectFromTopLeft(CGRect topLeftRect, NSScreen * _Nullable screen) {
    (void)screen;
    NSScreen *primary = PrimaryGlobalScreen();
    CGFloat maxY = primary ? NSMaxY(primary.frame) : 900.0;
    return NSMakeRect(topLeftRect.origin.x, maxY - topLeftRect.origin.y - topLeftRect.size.height, topLeftRect.size.width, topLeftRect.size.height);
}

// ---------------------------------------------------------------------------
// Metal Pipeline Registry (4 real Metal shaders compiled on system GPU)
// ---------------------------------------------------------------------------

@interface KlausMetalRegistry : NSObject
@property(nonatomic, strong, nullable) id<MTLDevice> device;
@property(nonatomic, strong, nullable) id<MTLCommandQueue> queue;
@property(nonatomic, strong, nullable) id<MTLLibrary> library;
@property(nonatomic, strong, nullable) id<MTLRenderPipelineState> haloPipeline;
@property(nonatomic, strong, nullable) id<MTLRenderPipelineState> motionBlurPipeline;
@property(nonatomic, strong, nullable) id<MTLRenderPipelineState> inkTrailPipeline;
@property(nonatomic, strong, nullable) id<MTLRenderPipelineState> receiptCardPipeline;
@property(nonatomic, copy, nullable) NSString *compileError;
@property(nonatomic, assign) BOOL ready;
@property(nonatomic, assign) BOOL pipelinesValidated;
+ (instancetype)shared;
- (BOOL)ensurePipelines;
- (void)releaseIdlePipelines;
- (NSDictionary *)statusDictionary;
@end

@implementation KlausMetalRegistry
+ (instancetype)shared {
    static KlausMetalRegistry *inst = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        inst = [[KlausMetalRegistry alloc] init];
    });
    return inst;
}

- (id<MTLRenderPipelineState>)buildPipelineWithVertex:(NSString *)vName fragment:(NSString *)fName error:(NSError **)errorOut {
    id<MTLFunction> vf = [self.library newFunctionWithName:vName];
    id<MTLFunction> ff = [self.library newFunctionWithName:fName];
    if (!vf || !ff) {
        if (errorOut) {
            *errorOut = [NSError errorWithDomain:@"KlausOverlayMetal" code:2 userInfo:@{
                NSLocalizedDescriptionKey: [NSString stringWithFormat:@"Missing shader function %@ / %@", vName, fName]
            }];
        }
        return nil;
    }
    MTLRenderPipelineDescriptor *desc = [[MTLRenderPipelineDescriptor alloc] init];
    desc.vertexFunction = vf;
    desc.fragmentFunction = ff;
    desc.colorAttachments[0].pixelFormat = MTLPixelFormatBGRA8Unorm;
    desc.colorAttachments[0].blendingEnabled = YES;
    desc.colorAttachments[0].rgbBlendOperation = MTLBlendOperationAdd;
    desc.colorAttachments[0].alphaBlendOperation = MTLBlendOperationAdd;
    desc.colorAttachments[0].sourceRGBBlendFactor = MTLBlendFactorOne;
    desc.colorAttachments[0].destinationRGBBlendFactor = MTLBlendFactorOneMinusSourceAlpha;
    desc.colorAttachments[0].sourceAlphaBlendFactor = MTLBlendFactorOne;
    desc.colorAttachments[0].destinationAlphaBlendFactor = MTLBlendFactorOneMinusSourceAlpha;
    return [self.device newRenderPipelineStateWithDescriptor:desc error:errorOut];
}

- (instancetype)init {
    self = [super init];
    if (!self) return nil;
    self.device = MTLCreateSystemDefaultDevice();
    if (!self.device) {
        self.compileError = @"No Metal device available";
        return self;
    }
    self.queue = [self.device newCommandQueue];
    if (![self buildAllPipelines]) {
        return self;
    }
    self.pipelinesValidated = YES;
    self.ready = YES;
    return self;
}

- (BOOL)buildAllPipelines {
    if (!self.device) return NO;
    if (self.queue && self.haloPipeline && self.motionBlurPipeline && self.inkTrailPipeline && self.receiptCardPipeline) {
        return YES;
    }
    @autoreleasepool {
        if (!self.queue) self.queue = [self.device newCommandQueue];
        NSError *err = nil;
        NSData *mlb = LoadEmbeddedMetallibData();
        if (mlb.length > 0) {
            dispatch_data_t dd = dispatch_data_create(mlb.bytes, mlb.length, dispatch_get_main_queue(), DISPATCH_DATA_DESTRUCTOR_DEFAULT);
            self.library = [self.device newLibraryWithData:dd error:&err];
        }
        if (!self.library) {
            NSString *msl = LoadEmbeddedMetalSource();
            if (!msl.length) {
                self.compileError = @"Embedded companion-shaders.metal section missing";
                return NO;
            }
            MTLCompileOptions *opts = [[MTLCompileOptions alloc] init];
            self.library = [self.device newLibraryWithSource:msl options:opts error:&err];
        }
        if (!self.library) {
            self.compileError = err.localizedDescription ?: @"Metal library compile failed";
            return NO;
        }
        self.haloPipeline = [self buildPipelineWithVertex:@"haloVertex" fragment:@"haloFragment" error:&err];
        if (!self.haloPipeline) { self.compileError = err.localizedDescription; self.library = nil; return NO; }
        self.motionBlurPipeline = [self buildPipelineWithVertex:@"motionBlurVertex" fragment:@"motionBlurFragment" error:&err];
        if (!self.motionBlurPipeline) { self.compileError = err.localizedDescription; self.library = nil; return NO; }
        self.inkTrailPipeline = [self buildPipelineWithVertex:@"inkTrailVertex" fragment:@"inkTrailFragment" error:&err];
        if (!self.inkTrailPipeline) { self.compileError = err.localizedDescription; self.library = nil; return NO; }
        self.receiptCardPipeline = [self buildPipelineWithVertex:@"receiptCardVertex" fragment:@"receiptCardFragment" error:&err];
        if (!self.receiptCardPipeline) { self.compileError = err.localizedDescription; self.library = nil; return NO; }
        self.library = nil;
    }
    malloc_zone_pressure_relief(NULL, 0);
    return YES;
}

- (BOOL)ensurePipelines {
    if (!self.ready) return NO;
    return [self buildAllPipelines];
}

- (void)releaseIdlePipelines {
    if (!self.pipelinesValidated) return;
    @autoreleasepool {
        self.haloPipeline = nil;
        self.motionBlurPipeline = nil;
        self.inkTrailPipeline = nil;
        self.receiptCardPipeline = nil;
        self.library = nil;
        self.queue = nil;
    }
}

- (NSDictionary *)statusDictionary {
    BOOL ok = self.ready && self.pipelinesValidated;
    return @{
        @"available": self.device ? @YES : @NO,
        @"deviceName": self.device.name ?: @"",
        @"shadersCompiled": ok ? @YES : @NO,
        @"pipelines": @{
            @"halo": (self.haloPipeline || ok) ? @YES : @NO,
            @"motionBlur": (self.motionBlurPipeline || ok) ? @YES : @NO,
            @"inkTrail": (self.inkTrailPipeline || ok) ? @YES : @NO,
            @"receiptCard": (self.receiptCardPipeline || ok) ? @YES : @NO,
        },
        @"compileError": self.compileError ?: @"",
    };
}
@end

// ---------------------------------------------------------------------------
// Metal-backed NSView base with offscreen PNG readback support
// ---------------------------------------------------------------------------

@interface KlausMetalView : NSView {
    IOSurfaceRef _singleSurface;
    id<MTLTexture> _singleTexture;
    NSUInteger _singleW;
    NSUInteger _singleH;
}
@property(nonatomic, strong, readonly, nullable) CAMetalLayer *metalLayer;
@property(nonatomic, assign) NSUInteger framesRendered;
@property(nonatomic, assign) CGFloat maxRenderScale;
@property(nonatomic, assign) BOOL singleSurfaceMode;
- (instancetype)initWithFrame:(NSRect)frameRect singleSurface:(BOOL)singleSurface;
- (void)encodeIntoCommandBuffer:(id<MTLCommandBuffer>)cmd texture:(id<MTLTexture>)texture width:(NSUInteger)w height:(NSUInteger)h;
- (void)drawNow;
- (void)releaseDrawableBacking;
- (void)destroyDrawableBacking;
- (nullable NSData *)renderSnapshotPngData;
@end

@implementation KlausMetalView
- (instancetype)initWithFrame:(NSRect)frameRect {
    return [self initWithFrame:frameRect singleSurface:NO];
}

- (instancetype)initWithFrame:(NSRect)frameRect singleSurface:(BOOL)singleSurface {
    self = [super initWithFrame:frameRect];
    if (!self) return nil;
    self.maxRenderScale = 1.0;
    self.singleSurfaceMode = singleSurface;
    self.wantsLayer = YES;
    if (singleSurface) {
        CALayer *l = [CALayer layer];
        l.opaque = NO;
        l.contentsGravity = kCAGravityResize;
        self.layer = l;
    } else {
        CAMetalLayer *ml = [CAMetalLayer layer];
        ml.device = [KlausMetalRegistry shared].device;
        ml.pixelFormat = MTLPixelFormatBGRA8Unorm;
        ml.opaque = NO;
        ml.framebufferOnly = YES;
        ml.maximumDrawableCount = 2;
        CGFloat s = NSScreen.mainScreen.backingScaleFactor ?: 2.0;
        ml.contentsScale = MIN(s, self.maxRenderScale);
        self.layer = ml;
    }
    return self;
}

- (void)dealloc {
    _singleTexture = nil;
    if (_singleSurface) {
        CFRelease(_singleSurface);
        _singleSurface = NULL;
    }
}

- (nullable CAMetalLayer *)metalLayer {
    return [self.layer isKindOfClass:CAMetalLayer.class] ? (CAMetalLayer *)self.layer : nil;
}

- (void)setFrameSize:(NSSize)newSize {
    [super setFrameSize:newSize];
    if (self.singleSurfaceMode) return;
    CAMetalLayer *ml = self.metalLayer;
    if (!ml) return;
    CGFloat rawScale = self.window.backingScaleFactor ?: NSScreen.mainScreen.backingScaleFactor ?: 2.0;
    CGFloat scale = MIN(rawScale, self.maxRenderScale > 0.0 ? self.maxRenderScale : 2.0);
    CGSize target = CGSizeMake(MAX(1.0, floor(newSize.width * scale)), MAX(1.0, floor(newSize.height * scale)));
    if (fabs(ml.contentsScale - scale) > 0.01) {
        ml.contentsScale = scale;
    }
    if (!CGSizeEqualToSize(ml.drawableSize, target)) {
        ml.drawableSize = target;
    }
}

- (void)encodeIntoCommandBuffer:(id<MTLCommandBuffer>)cmd texture:(id<MTLTexture>)texture width:(NSUInteger)w height:(NSUInteger)h {
    (void)cmd; (void)texture; (void)w; (void)h;
}

- (void)releaseDrawableBacking {
    if (self.singleSurfaceMode) {
        [self destroyDrawableBacking];
        return;
    }
    CAMetalLayer *ml = self.metalLayer;
    if (ml) {
        ml.contents = nil;
        ml.drawableSize = CGSizeMake(1.0, 1.0);
    }
}

- (void)destroyDrawableBacking {
    if (self.singleSurfaceMode) {
        self.layer.contents = nil;
        if (_singleTexture) {
            [_singleTexture setPurgeableState:MTLPurgeableStateEmpty];
            _singleTexture = nil;
        }
        if (_singleSurface) {
            IOSurfaceSetPurgeable(_singleSurface, kIOSurfacePurgeableEmpty, NULL);
            CFRelease(_singleSurface);
            _singleSurface = NULL;
            _singleW = 0;
            _singleH = 0;
        }
        return;
    }
}

- (void)drawNow {
    @autoreleasepool {
        KlausMetalRegistry *reg = [KlausMetalRegistry shared];
        if (![reg ensurePipelines] || !reg.device) return;
        CGFloat rawScale = self.window.backingScaleFactor ?: NSScreen.mainScreen.backingScaleFactor ?: 2.0;
        CGFloat scale = MIN(rawScale, self.maxRenderScale > 0.0 ? self.maxRenderScale : 2.0);
        CGSize sz = self.bounds.size;
        if (sz.width < 1.0 || sz.height < 1.0) return;

        if (self.singleSurfaceMode) {
            NSUInteger w = (NSUInteger)MAX(1.0, floor(sz.width * scale));
            NSUInteger h = (NSUInteger)MAX(1.0, floor(sz.height * scale));
            if (!_singleSurface || !_singleTexture || _singleW != w || _singleH != h) {
                _singleTexture = nil;
                if (_singleSurface) {
                    CFRelease(_singleSurface);
                    _singleSurface = NULL;
                }
                NSUInteger bpr = ((w * 4 + 63) & ~(NSUInteger)63);
                NSDictionary *props = @{
                    (__bridge NSString *)kIOSurfaceWidth: @(w),
                    (__bridge NSString *)kIOSurfaceHeight: @(h),
                    (__bridge NSString *)kIOSurfaceBytesPerElement: @4,
                    (__bridge NSString *)kIOSurfaceBytesPerRow: @(bpr),
                    (__bridge NSString *)kIOSurfaceAllocSize: @(bpr * h),
                    (__bridge NSString *)kIOSurfacePixelFormat: @(kCVPixelFormatType_32BGRA),
                };
                _singleSurface = IOSurfaceCreate((__bridge CFDictionaryRef)props);
                _singleW = w;
                _singleH = h;
                if (_singleSurface) {
                    MTLTextureDescriptor *td = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm width:w height:h mipmapped:NO];
                    td.usage = MTLTextureUsageRenderTarget;
                    td.storageMode = MTLStorageModeShared;
                    _singleTexture = [reg.device newTextureWithDescriptor:td iosurface:_singleSurface plane:0];
                }
            }
            if (!_singleSurface || !_singleTexture) return;
            uint32_t oldPurgeable = 0;
            IOSurfaceSetPurgeable(_singleSurface, kIOSurfacePurgeableNonVolatile, &oldPurgeable);
            id<MTLCommandBuffer> cmd = [reg.queue commandBuffer];
            if (!cmd) return;
            [self encodeIntoCommandBuffer:cmd texture:_singleTexture width:w height:h];
            [cmd commit];
            [cmd waitUntilCompleted];
            [CATransaction begin];
            [CATransaction setDisableActions:YES];
            self.layer.contentsScale = scale;
            self.layer.contents = nil;
            self.layer.contents = (__bridge id)_singleSurface;
            [CATransaction commit];
            self.framesRendered += 1;
            return;
        }

        CAMetalLayer *ml = self.metalLayer;
        if (!ml) return;
        if (!ml.device) {
            ml.device = reg.device;
        }
        CGSize target = CGSizeMake(floor(sz.width * scale), floor(sz.height * scale));
        if (fabs(ml.contentsScale - scale) > 0.01) {
            ml.contentsScale = scale;
        }
        if (!CGSizeEqualToSize(ml.drawableSize, target)) {
            ml.drawableSize = target;
        }
        id<CAMetalDrawable> drawable = [ml nextDrawable];
        if (!drawable) return;
        id<MTLCommandBuffer> cmd = [reg.queue commandBuffer];
        if (!cmd) return;
        [self encodeIntoCommandBuffer:cmd texture:drawable.texture width:drawable.texture.width height:drawable.texture.height];
        [cmd presentDrawable:drawable];
        [cmd commit];
        self.framesRendered += 1;
    }
}

- (nullable NSData *)renderSnapshotPngData {
    @autoreleasepool {
    KlausMetalRegistry *reg = [KlausMetalRegistry shared];
    if (![reg ensurePipelines] || !reg.device) return nil;
    CGFloat rawScale = self.window.backingScaleFactor ?: 2.0;
    CGFloat scale = MIN(rawScale, 2.0);
    NSUInteger w = (NSUInteger)MAX(1.0, floor(self.bounds.size.width * scale));
    NSUInteger h = (NSUInteger)MAX(1.0, floor(self.bounds.size.height * scale));
    MTLTextureDescriptor *td = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm width:w height:h mipmapped:NO];
    td.usage = MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead;
    td.storageMode = MTLStorageModeManaged;
    id<MTLTexture> tex = [reg.device newTextureWithDescriptor:td];
    if (!tex) return nil;
    id<MTLCommandBuffer> cmd = [reg.queue commandBuffer];
    if (!cmd) return nil;
    [self encodeIntoCommandBuffer:cmd texture:tex width:w height:h];
    id<MTLBlitCommandEncoder> blit = [cmd blitCommandEncoder];
    [blit synchronizeResource:tex];
    [blit endEncoding];
    [cmd commit];
    [cmd waitUntilCompleted];
    NSMutableData *bgra = [NSMutableData dataWithLength:w * h * 4];
    [tex getBytes:bgra.mutableBytes bytesPerRow:w * 4 fromRegion:MTLRegionMake2D(0, 0, w, h) mipmapLevel:0];
    CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
    CGContextRef ctx = CGBitmapContextCreate(bgra.mutableBytes, w, h, 8, w * 4, cs,
        (CGBitmapInfo)(kCGBitmapByteOrder32Little | kCGImageAlphaPremultipliedFirst));
    CGImageRef cgImg = ctx ? CGBitmapContextCreateImage(ctx) : NULL;
    if (ctx) CGContextRelease(ctx);
    CGColorSpaceRelease(cs);
    if (!cgImg) return nil;
    NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithCGImage:cgImg];
    CGImageRelease(cgImg);
    NSData *png = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
    return png;
    }
}
@end

// ---------------------------------------------------------------------------
// 1. Companion Island (Halo shader + rounded backdrop blur + spring morph + buttons)
// ---------------------------------------------------------------------------

@interface KlausHaloView : KlausMetalView
@property(nonatomic, assign) BOOL receiptMode;
@property(nonatomic, assign) float timeSec;
@property(nonatomic, assign) float audioLevel;
@property(nonatomic, assign) float cornerRadius;
@property(nonatomic, assign) float foldProgress;
@property(nonatomic, assign) float targetFoldProgress;
@property(nonatomic, assign) BOOL darkTheme;
@property(nonatomic, assign) BOOL reducedMotion;
@property(nonatomic, assign) BOOL glassBackdrop;
@property(nonatomic, assign) float submitPulse;
@property(nonatomic, assign) float headerHeight;
@property(nonatomic, assign) int phaseCode;
@property(nonatomic, assign) simd_float4 primaryColor;
@property(nonatomic, assign) simd_float4 accentColor;
@property(nonatomic, strong) NSArray<NSNumber *> *bars;
@property(nonatomic, weak, nullable) id clickTarget;
@property(nonatomic, assign, nullable) SEL clickAction;
@end

@implementation KlausHaloView
- (instancetype)initWithFrame:(NSRect)frameRect {
    return [super initWithFrame:frameRect singleSurface:YES];
}
- (void)mouseUp:(NSEvent *)event {
    if (self.receiptMode && self.clickTarget && self.clickAction) {
        NSPoint p = [self convertPoint:event.locationInWindow fromView:nil];
        if (NSPointInRect(p, self.bounds)) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Warc-performSelector-leaks"
            [self.clickTarget performSelector:self.clickAction withObject:self];
#pragma clang diagnostic pop
        }
    }
}
- (void)encodeIntoCommandBuffer:(id<MTLCommandBuffer>)cmd texture:(id<MTLTexture>)texture width:(NSUInteger)w height:(NSUInteger)h {
    KlausMetalRegistry *reg = [KlausMetalRegistry shared];
    if (self.receiptMode) {
        if (!reg.receiptCardPipeline) return;
        KlausReceiptUniforms u;
        memset(&u, 0, sizeof(u));
        u.resolution = simd_make_float2((float)self.bounds.size.width, (float)self.bounds.size.height);
        u.foldProgress = self.foldProgress;
        u.time = self.timeSec;
        u.darkTheme = self.darkTheme ? 1.0f : 0.0f;
        u.reducedMotion = self.reducedMotion ? 1.0f : 0.0f;
        u.accentColor = simd_make_float4(0.14f, 0.56f, 0.96f, 1.0f);

        MTLRenderPassDescriptor *rpd = [MTLRenderPassDescriptor renderPassDescriptor];
        rpd.colorAttachments[0].texture = texture;
        rpd.colorAttachments[0].loadAction = MTLLoadActionClear;
        rpd.colorAttachments[0].storeAction = MTLStoreActionStore;
        rpd.colorAttachments[0].clearColor = MTLClearColorMake(0, 0, 0, 0);
        id<MTLRenderCommandEncoder> enc = [cmd renderCommandEncoderWithDescriptor:rpd];
        [enc setRenderPipelineState:reg.receiptCardPipeline];
        [enc setVertexBytes:&u length:sizeof(u) atIndex:0];
        [enc setFragmentBytes:&u length:sizeof(u) atIndex:0];
        [enc drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:12];
        [enc endEncoding];
        (void)w; (void)h;
        return;
    }
    if (!reg.haloPipeline) return;
    KlausHaloUniforms u;
    memset(&u, 0, sizeof(u));
    u.resolution = simd_make_float2((float)self.bounds.size.width, (float)self.bounds.size.height);
    u.time = self.timeSec;
    u.audioLevel = self.audioLevel;
    u.primaryColor = self.primaryColor;
    u.accentColor = self.accentColor;
    u.cornerRadius = self.cornerRadius;
    u.darkTheme = self.darkTheme ? 1.0f : 0.0f;
    u.reducedMotion = self.reducedMotion ? 1.0f : 0.0f;
    u.phaseCode = (float)self.phaseCode;
    u.glassBackdrop = self.glassBackdrop ? 1.0f : 0.0f;
    u.submitPulse = self.submitPulse;
    u.headerHeight = self.headerHeight > 0.0f ? self.headerHeight : (float)self.bounds.size.height;
    for (int i = 0; i < 12; i++) {
        float base = (i < (int)self.bars.count) ? [self.bars[i] floatValue] : 0.25f;
        if (!self.reducedMotion && self.audioLevel > 0.02f) {
            base = fminf(1.0f, fmaxf(0.14f, base + 0.35f * self.audioLevel * sinf(self.timeSec * 6.0f + i * 0.65f)));
        }
        u.bars[i] = base;
    }
    MTLRenderPassDescriptor *rpd = [MTLRenderPassDescriptor renderPassDescriptor];
    rpd.colorAttachments[0].texture = texture;
    rpd.colorAttachments[0].loadAction = MTLLoadActionClear;
    rpd.colorAttachments[0].storeAction = MTLStoreActionStore;
    rpd.colorAttachments[0].clearColor = MTLClearColorMake(0, 0, 0, 0);
    id<MTLRenderCommandEncoder> enc = [cmd renderCommandEncoderWithDescriptor:rpd];
    [enc setRenderPipelineState:reg.haloPipeline];
    [enc setFragmentBytes:&u length:sizeof(u) atIndex:0];
    [enc drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:6];
    [enc endEncoding];
    (void)w; (void)h;
}
@end

// ---------------------------------------------------------------------------
// 2. Pointer Overlay (MotionBlur shader + logarithmic CVDisplayLink motion)
// ---------------------------------------------------------------------------

@interface KlausPointerView : KlausMetalView
@property(nonatomic, assign) simd_float2 currentPos;
@property(nonatomic, assign) simd_float2 targetPos;
@property(nonatomic, assign) simd_float2 velocity;
@property(nonatomic, assign) float speedPtsPerSec;
@property(nonatomic, assign) float timeSec;
@property(nonatomic, assign) float rippleProgress;
@property(nonatomic, assign) int styleCode;
@property(nonatomic, assign) int phaseCode;
@property(nonatomic, assign) BOOL darkTheme;
@property(nonatomic, assign) BOOL reducedMotion;
@property(nonatomic, assign) BOOL animating;
@end

@implementation KlausPointerView
- (instancetype)initWithFrame:(NSRect)frameRect {
    return [super initWithFrame:frameRect singleSurface:YES];
}
- (BOOL)stepSimulationWithDt:(float)dt {
    self.timeSec += dt;
    BOOL stillMoving = NO;
    simd_float2 diff = self.targetPos - self.currentPos;
    float dist = simd_length(diff);
    if (dist > 0.75f && !self.reducedMotion && self.speedPtsPerSec < 50000.0f) {
        // Logarithmic deceleration curve aligned to speed preset (balanced=5200, deliberate=2600)
        float stepSpeed = fmaxf(420.0f, fminf(self.speedPtsPerSec, dist * 16.0f));
        float stepDist = fminf(dist, stepSpeed * dt);
        simd_float2 dir = diff / dist;
        self.velocity = dir * stepSpeed;
        self.currentPos = self.currentPos + dir * stepDist;
        stillMoving = simd_length(self.targetPos - self.currentPos) > 0.75f;
    } else {
        self.currentPos = self.targetPos;
        self.velocity = simd_make_float2(0.0f, 0.0f);
    }
    if (self.rippleProgress > 0.0f && self.rippleProgress < 1.0f) {
        self.rippleProgress = fminf(1.0f, self.rippleProgress + dt * 2.4f);
        if (self.rippleProgress < 1.0f) stillMoving = YES;
        else self.rippleProgress = 0.0f;
    }
    self.animating = stillMoving;
    return stillMoving;
}

- (void)encodeIntoCommandBuffer:(id<MTLCommandBuffer>)cmd texture:(id<MTLTexture>)texture width:(NSUInteger)w height:(NSUInteger)h {
    KlausMetalRegistry *reg = [KlausMetalRegistry shared];
    if (!reg.motionBlurPipeline) return;
    KlausMotionBlurUniforms u;
    memset(&u, 0, sizeof(u));
    u.resolution = simd_make_float2((float)self.bounds.size.width, (float)self.bounds.size.height);
    // Compact pointer panel centers the active cursor inside its own Metal surface
    // while NSPanel repositions in screen coordinates, keeping RSS tiny (< 1.5 MB).
    u.pointerPos = simd_make_float2((float)self.bounds.size.width * 0.5f, (float)self.bounds.size.height * 0.5f);
    u.velocity = self.velocity;
    u.time = self.timeSec;
    u.rippleProgress = self.rippleProgress;
    u.primaryColor = simd_make_float4(0.15f, 0.52f, 0.98f, 1.0f);
    u.accentColor = simd_make_float4(0.38f, 0.76f, 1.0f, 1.0f);
    u.styleCode = (float)self.styleCode;
    u.phaseCode = (float)self.phaseCode;
    u.darkTheme = self.darkTheme ? 1.0f : 0.0f;
    u.reducedMotion = self.reducedMotion ? 1.0f : 0.0f;
    MTLRenderPassDescriptor *rpd = [MTLRenderPassDescriptor renderPassDescriptor];
    rpd.colorAttachments[0].texture = texture;
    rpd.colorAttachments[0].loadAction = MTLLoadActionClear;
    rpd.colorAttachments[0].storeAction = MTLStoreActionStore;
    rpd.colorAttachments[0].clearColor = MTLClearColorMake(0, 0, 0, 0);
    id<MTLRenderCommandEncoder> enc = [cmd renderCommandEncoderWithDescriptor:rpd];
    [enc setRenderPipelineState:reg.motionBlurPipeline];
    [enc setFragmentBytes:&u length:sizeof(u) atIndex:0];
    [enc drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:6];
    [enc endEncoding];
    (void)w; (void)h;
}
@end

// ---------------------------------------------------------------------------
// 3. Guide / Annotation Overlay (InkTrail Metal shader + frosted platters)
// ---------------------------------------------------------------------------

@interface KlausInkView : KlausMetalView
@property(nonatomic, assign) float timeSec;
@property(nonatomic, assign) BOOL darkTheme;
@property(nonatomic, assign) BOOL reducedMotion;
@property(nonatomic, strong) NSMutableData *segmentsBuffer;
@property(nonatomic, assign) NSUInteger segmentCount;
@property(nonatomic, strong, nullable) id<MTLBuffer> gpuSegmentBuffer;
@end

@implementation KlausInkView
- (instancetype)initWithFrame:(NSRect)frameRect {
    self = [super initWithFrame:frameRect singleSurface:YES];
    if (self) {
        self.segmentsBuffer = [NSMutableData data];
    }
    return self;
}

- (void)encodeIntoCommandBuffer:(id<MTLCommandBuffer>)cmd texture:(id<MTLTexture>)texture width:(NSUInteger)w height:(NSUInteger)h {
    KlausMetalRegistry *reg = [KlausMetalRegistry shared];
    if (!reg.inkTrailPipeline) return;
    KlausInkUniforms u;
    memset(&u, 0, sizeof(u));
    u.resolution = simd_make_float2((float)self.bounds.size.width, (float)self.bounds.size.height);
    u.time = self.timeSec;
    NSUInteger count = MIN(self.segmentCount, (NSUInteger)256);
    u.segmentCount = (float)count;
    u.reducedMotion = self.reducedMotion ? 1.0f : 0.0f;
    u.darkTheme = self.darkTheme ? 1.0f : 0.0f;

    NSUInteger maxBytes = 256 * sizeof(KlausInkSegmentGPU);
    if (!self.gpuSegmentBuffer) {
        self.gpuSegmentBuffer = [reg.device newBufferWithLength:maxBytes options:MTLResourceStorageModeShared];
    }
    if (!self.gpuSegmentBuffer) return;
    if (count > 0 && self.segmentsBuffer.length >= count * sizeof(KlausInkSegmentGPU)) {
        memcpy(self.gpuSegmentBuffer.contents, self.segmentsBuffer.bytes, count * sizeof(KlausInkSegmentGPU));
    } else {
        memset(self.gpuSegmentBuffer.contents, 0, sizeof(KlausInkSegmentGPU));
    }

    MTLRenderPassDescriptor *rpd = [MTLRenderPassDescriptor renderPassDescriptor];
    rpd.colorAttachments[0].texture = texture;
    rpd.colorAttachments[0].loadAction = MTLLoadActionClear;
    rpd.colorAttachments[0].storeAction = MTLStoreActionStore;
    rpd.colorAttachments[0].clearColor = MTLClearColorMake(0, 0, 0, 0);
    id<MTLRenderCommandEncoder> enc = [cmd renderCommandEncoderWithDescriptor:rpd];
    [enc setRenderPipelineState:reg.inkTrailPipeline];
    [enc setFragmentBytes:&u length:sizeof(u) atIndex:0];
    [enc setFragmentBuffer:self.gpuSegmentBuffer offset:0 atIndex:1];
    [enc drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:6];
    [enc endEncoding];
    (void)w; (void)h;
}
@end

// Receipt card rendering shares KlausHaloView's CAMetalLayer via receiptMode=YES.

// ---------------------------------------------------------------------------
// 5. Draggable Klaus.app View (real NSDraggingSource for Permission Guide)
// ---------------------------------------------------------------------------

@interface KlausDraggableAppView : NSView <NSDraggingSource>
@property(nonatomic, copy) NSString *appBundlePath;
@property(nonatomic, assign) BOOL darkTheme;
@end

@implementation KlausDraggableAppView
- (NSDragOperation)draggingSession:(NSDraggingSession *)session sourceOperationMaskForDraggingContext:(NSDraggingContext)context {
    (void)session;
    return (context == NSDraggingContextOutsideApplication) ? NSDragOperationCopy : NSDragOperationCopy;
}

- (void)mouseDown:(NSEvent *)event {
    NSString *path = self.appBundlePath.length ? self.appBundlePath : @"/Applications/Klaus.app";
    NSURL *url = [NSURL fileURLWithPath:path];
    NSDraggingItem *item = [[NSDraggingItem alloc] initWithPasteboardWriter:url];
    NSImage *icon = [NSWorkspace.sharedWorkspace iconForFile:path];
    if (!icon) icon = [NSImage imageWithSystemSymbolName:@"app.badge.checkmark" accessibilityDescription:@"Klaus"];
    icon.size = NSMakeSize(36, 36);
    [item setDraggingFrame:NSMakeRect(4, 4, 36, 36) contents:icon];
    [self beginDraggingSessionWithItems:@[item] event:event source:self];
    EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"permissionGuide", @"action": @"dragStarted", @"path": path});
}
@end

// Crisp CAShapeLayer vector icon view for standard companion symbols (zero AppKit drawRect
// backing store and avoids mapping Apple's ~5 MB SFSymbols Assets.car archive).
@interface KlausSymbolBadgeView : NSView {
    CAShapeLayer *_primaryLayer;
    CAShapeLayer *_secondaryLayer;
}
@property(nonatomic, copy) NSString *symbolName;
@property(nonatomic, strong) NSColor *tintColor;
- (void)rebuildPaths;
@end

@implementation KlausSymbolBadgeView
+ (BOOL)isBuiltInSymbol:(NSString *)name {
    return [name isEqualToString:@"hand.tap.fill"]
        || [name isEqualToString:@"cursorarrow.click"]
        || [name isEqualToString:@"arrow.up.right"]
        || [name isEqualToString:@"checkmark.circle.fill"]
        || [name isEqualToString:@"sparkles"]
        || [name isEqualToString:@"app.badge.checkmark"];
}

- (instancetype)initWithFrame:(NSRect)frameRect {
    self = [super initWithFrame:frameRect];
    if (self) {
        self.wantsLayer = YES;
        _primaryLayer = [CAShapeLayer layer];
        _primaryLayer.frame = self.bounds;
        _primaryLayer.lineCap = kCALineCapRound;
        _primaryLayer.lineJoin = kCALineJoinRound;
        [self.layer addSublayer:_primaryLayer];

        _secondaryLayer = [CAShapeLayer layer];
        _secondaryLayer.frame = self.bounds;
        _secondaryLayer.lineCap = kCALineCapRound;
        _secondaryLayer.lineJoin = kCALineJoinRound;
        [self.layer addSublayer:_secondaryLayer];
    }
    return self;
}

- (void)setSymbolName:(NSString *)symbolName {
    _symbolName = [symbolName copy];
    [self rebuildPaths];
}

- (void)setTintColor:(NSColor *)tintColor {
    _tintColor = tintColor;
    [self rebuildPaths];
}

- (void)setFrameSize:(NSSize)newSize {
    [super setFrameSize:newSize];
    _primaryLayer.frame = self.bounds;
    _secondaryLayer.frame = self.bounds;
    [self rebuildPaths];
}

- (void)rebuildPaths {
    NSRect b = self.bounds;
    CGFloat w = b.size.width, h = b.size.height;
    if (w < 1.0 || h < 1.0) return;
    NSColor *col = self.tintColor ?: [NSColor colorWithRed:0.12 green:0.50 blue:0.96 alpha:1.0];
    NSString *sym = self.symbolName ?: @"hand.tap.fill";

    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    _primaryLayer.frame = b;
    _secondaryLayer.frame = b;
    _primaryLayer.path = NULL;
    _secondaryLayer.path = NULL;

    if ([sym isEqualToString:@"app.badge.checkmark"]) {
        CGPathRef rounded = CGPathCreateWithRoundedRect(NSInsetRect(b, 3, 3), 7, 7, NULL);
        _primaryLayer.path = rounded;
        _primaryLayer.fillColor = [col colorWithAlphaComponent:0.16].CGColor;
        _primaryLayer.strokeColor = col.CGColor;
        _primaryLayer.lineWidth = 1.8;
        CGPathRelease(rounded);

        CGMutablePathRef chk = CGPathCreateMutable();
        CGPathMoveToPoint(chk, NULL, w * 0.28, h * 0.50);
        CGPathAddLineToPoint(chk, NULL, w * 0.44, h * 0.34);
        CGPathAddLineToPoint(chk, NULL, w * 0.72, h * 0.66);
        _secondaryLayer.path = chk;
        _secondaryLayer.fillColor = [NSColor clearColor].CGColor;
        _secondaryLayer.strokeColor = col.CGColor;
        _secondaryLayer.lineWidth = 2.2;
        CGPathRelease(chk);
    } else if ([sym isEqualToString:@"arrow.up.right"]) {
        CGMutablePathRef p = CGPathCreateMutable();
        CGPathMoveToPoint(p, NULL, w * 0.24, h * 0.24);
        CGPathAddLineToPoint(p, NULL, w * 0.76, h * 0.76);
        CGPathMoveToPoint(p, NULL, w * 0.38, h * 0.76);
        CGPathAddLineToPoint(p, NULL, w * 0.76, h * 0.76);
        CGPathAddLineToPoint(p, NULL, w * 0.76, h * 0.38);
        _primaryLayer.path = p;
        _primaryLayer.fillColor = [NSColor clearColor].CGColor;
        _primaryLayer.strokeColor = col.CGColor;
        _primaryLayer.lineWidth = 2.0;
        CGPathRelease(p);
    } else if ([sym isEqualToString:@"checkmark.circle.fill"]) {
        CGPathRef circle = CGPathCreateWithEllipseInRect(NSInsetRect(b, 1.5, 1.5), NULL);
        _primaryLayer.path = circle;
        _primaryLayer.fillColor = col.CGColor;
        _primaryLayer.strokeColor = NULL;
        CGPathRelease(circle);

        CGMutablePathRef chk = CGPathCreateMutable();
        CGPathMoveToPoint(chk, NULL, w * 0.28, h * 0.50);
        CGPathAddLineToPoint(chk, NULL, w * 0.44, h * 0.34);
        CGPathAddLineToPoint(chk, NULL, w * 0.72, h * 0.66);
        _secondaryLayer.path = chk;
        _secondaryLayer.fillColor = [NSColor clearColor].CGColor;
        _secondaryLayer.strokeColor = [NSColor whiteColor].CGColor;
        _secondaryLayer.lineWidth = 1.8;
        CGPathRelease(chk);
    } else if ([sym isEqualToString:@"sparkles"]) {
        // Primary 4-pointed sparkle star + secondary upper-right accent star
        CGMutablePathRef stars = CGPathCreateMutable();
        CGFloat cx = w * 0.42, cy = h * 0.46, r = w * 0.38, c = r * 0.16;
        CGPathMoveToPoint(stars, NULL, cx, cy + r);
        CGPathAddQuadCurveToPoint(stars, NULL, cx + c, cy + c, cx + r, cy);
        CGPathAddQuadCurveToPoint(stars, NULL, cx + c, cy - c, cx, cy - r);
        CGPathAddQuadCurveToPoint(stars, NULL, cx - c, cy - c, cx - r, cy);
        CGPathAddQuadCurveToPoint(stars, NULL, cx - c, cy + c, cx, cy + r);
        CGPathCloseSubpath(stars);

        CGFloat sx = w * 0.79, sy = h * 0.79, sr = w * 0.20, sc = sr * 0.18;
        CGPathMoveToPoint(stars, NULL, sx, sy + sr);
        CGPathAddQuadCurveToPoint(stars, NULL, sx + sc, sy + sc, sx + sr, sy);
        CGPathAddQuadCurveToPoint(stars, NULL, sx + sc, sy - sc, sx, sy - sr);
        CGPathAddQuadCurveToPoint(stars, NULL, sx - sc, sy - sc, sx - sr, sy);
        CGPathAddQuadCurveToPoint(stars, NULL, sx - sc, sy + sc, sx, sy + sr);
        CGPathCloseSubpath(stars);

        _primaryLayer.path = stars;
        _primaryLayer.fillColor = col.CGColor;
        _primaryLayer.strokeColor = NULL;
        CGPathRelease(stars);
    } else {
        // Default tap / pointer target glyph (hand.tap.fill / cursorarrow.click)
        CGPathRef outer = CGPathCreateWithEllipseInRect(NSInsetRect(b, 2.0, 2.0), NULL);
        _primaryLayer.path = outer;
        _primaryLayer.fillColor = [col colorWithAlphaComponent:0.18].CGColor;
        _primaryLayer.strokeColor = col.CGColor;
        _primaryLayer.lineWidth = 1.6;
        CGPathRelease(outer);

        CGPathRef inner = CGPathCreateWithEllipseInRect(NSInsetRect(b, w * 0.32, h * 0.32), NULL);
        _secondaryLayer.path = inner;
        _secondaryLayer.fillColor = col.CGColor;
        _secondaryLayer.strokeColor = NULL;
        CGPathRelease(inner);
    }
    [CATransaction commit];
}
@end

static NSFont *KlausTitleFont(void) {
    static NSFont *font = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        font = [NSFont fontWithName:@"HelveticaNeue-Medium" size:13.0]
            ?: [NSFont systemFontOfSize:13.0 weight:NSFontWeightMedium];
    });
    return font;
}

static NSFont *KlausBodyFont(void) {
    static NSFont *font = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        font = [NSFont fontWithName:@"HelveticaNeue-Medium" size:12.0]
            ?: [NSFont systemFontOfSize:12.0 weight:NSFontWeightMedium];
    });
    return font;
}

static CATextLayer *KlausMakeStatusTextLayer(CGRect frame) {
    CATextLayer *tl = [CATextLayer layer];
    tl.contentsScale = 2.0;
    tl.truncationMode = kCATruncationEnd;
    tl.alignmentMode = kCAAlignmentLeft;
    tl.backgroundColor = [NSColor clearColor].CGColor;
    tl.font = (__bridge CFTypeRef)KlausBodyFont();
    tl.fontSize = 11.5;
    tl.frame = frame;
    return tl;
}

static CATextLayer *KlausMakeTextLayer(CGRect frame, CGFloat fontSize, BOOL bold, BOOL wrapped) {
    (void)bold;
    CATextLayer *tl = [CATextLayer layer];
    tl.contentsScale = 2.0;
    tl.wrapped = wrapped;
    tl.truncationMode = kCATruncationEnd;
    tl.alignmentMode = kCAAlignmentLeft;
    tl.backgroundColor = [NSColor clearColor].CGColor;
    tl.font = (__bridge CFTypeRef)KlausBodyFont();
    tl.fontSize = fontSize;
    tl.frame = frame;
    return tl;
}

// Lightweight CoreText CATextLayer label view (avoids NSTextFieldCell, NSTextInputContext,
// SCIM input-method loaders, and AppKit cell appearance overhead).
@interface KlausTextView : NSView
@property(nonatomic, assign) NSInteger tag;
@property(nonatomic, strong, readonly) CATextLayer *textLayer;
@property(nonatomic, copy) NSString *stringValue;
@property(nonatomic, copy, nullable) NSAttributedString *attributedStringValue;
@property(nonatomic, strong) NSFont *font;
@property(nonatomic, strong) NSColor *textColor;
@property(nonatomic, assign) BOOL wrapped;
@property(nonatomic, copy) CATextLayerAlignmentMode alignmentMode;
+ (instancetype)labelWithString:(NSString *)text;
@end

@implementation KlausTextView
@synthesize tag = _textTag;
+ (instancetype)labelWithString:(NSString *)text {
    KlausTextView *v = [[KlausTextView alloc] initWithFrame:NSMakeRect(0, 0, 120, 18)];
    v.stringValue = text ?: @"";
    return v;
}
- (instancetype)initWithFrame:(NSRect)frameRect {
    self = [super initWithFrame:frameRect];
    if (!self) return nil;
    self.wantsLayer = YES;
    CATextLayer *tl = [CATextLayer layer];
    tl.contentsScale = 2.0;
    tl.truncationMode = kCATruncationEnd;
    tl.alignmentMode = kCAAlignmentLeft;
    tl.backgroundColor = [NSColor clearColor].CGColor;
    tl.frame = self.bounds;
    [self.layer addSublayer:tl];
    _textLayer = tl;
    self.font = KlausBodyFont();
    self.textColor = [NSColor whiteColor];
    return self;
}
- (void)setFrame:(NSRect)frame {
    [super setFrame:frame];
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    _textLayer.frame = self.bounds;
    [CATransaction commit];
}
- (void)setFrameSize:(NSSize)newSize {
    [super setFrameSize:newSize];
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    _textLayer.frame = NSMakeRect(0, 0, newSize.width, newSize.height);
    [CATransaction commit];
}
- (void)setStringValue:(NSString *)stringValue {
    _stringValue = [stringValue ?: @"" copy];
    _attributedStringValue = nil;
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    _textLayer.string = _stringValue;
    [CATransaction commit];
}
- (void)setAttributedStringValue:(NSAttributedString *)attributedStringValue {
    _attributedStringValue = [attributedStringValue copy];
    _stringValue = [attributedStringValue.string ?: @"" copy];
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    _textLayer.string = _attributedStringValue ?: @"";
    [CATransaction commit];
}
- (void)setFont:(NSFont *)font {
    _font = font;
    if (font) {
        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        _textLayer.font = (__bridge CFTypeRef)font;
        _textLayer.fontSize = font.pointSize;
        [CATransaction commit];
    }
}
- (void)setTextColor:(NSColor *)textColor {
    _textColor = textColor;
    if (textColor) {
        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        _textLayer.foregroundColor = textColor.CGColor;
        [CATransaction commit];
    }
}
- (void)setWrapped:(BOOL)wrapped {
    _wrapped = wrapped;
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    _textLayer.wrapped = wrapped;
    [CATransaction commit];
}
- (void)setAlignmentMode:(CATextLayerAlignmentMode)alignmentMode {
    _alignmentMode = [alignmentMode copy];
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    _textLayer.alignmentMode = alignmentMode;
    [CATransaction commit];
}
@end

// Lightweight pill button backed by CALayer + CATextLayer (avoids CoreUI/Assets.car
// and NSTextFieldCell overhead while rendering crisp light/dark translucent pills).
@interface KlausGuidePlatterView : NSView
@property(nonatomic, strong) CALayer *cardLayer;
@property(nonatomic, strong) KlausSymbolBadgeView *badgeView;
@property(nonatomic, strong) CATextLayer *titleLayer;
@end

@implementation KlausGuidePlatterView
@end

@interface KlausPillButton : NSView
@property(nonatomic, assign) NSInteger tag;
@property(nonatomic, strong) CATextLayer *titleLayer;
@property(nonatomic, weak, nullable) id target;
@property(nonatomic, assign, nullable) SEL action;
@property(nonatomic, assign) BOOL primary;
@property(nonatomic, assign) BOOL danger;
@property(nonatomic, assign) BOOL darkTheme;
- (instancetype)initWithTitle:(NSString *)title target:(id)target action:(SEL)action;
- (void)setTitle:(NSString *)title;
- (void)applyThemeDark:(BOOL)dark;
@end

@implementation KlausPillButton
@synthesize tag = _pillTag;
- (instancetype)initWithTitle:(NSString *)title target:(id)target action:(SEL)action {
    self = [super initWithFrame:NSMakeRect(0, 0, 56, 26)];
    if (!self) return nil;
    self.wantsLayer = YES;
    self.layer.cornerRadius = 11.0;
    self.layer.borderWidth = 1.0;
    self.target = target;
    self.action = action;

    CATextLayer *tl = [CATextLayer layer];
    tl.contentsScale = 2.0;
    tl.alignmentMode = kCAAlignmentCenter;
    tl.truncationMode = kCATruncationEnd;
    tl.backgroundColor = [NSColor clearColor].CGColor;
    tl.font = (__bridge CFTypeRef)KlausBodyFont();
    tl.fontSize = 11.5;
    tl.string = title ?: @"";
    [self.layer addSublayer:tl];
    self.titleLayer = tl;
    [self applyThemeDark:NO];
    return self;
}

- (void)setFrame:(NSRect)frame {
    [super setFrame:frame];
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    self.titleLayer.frame = CGRectMake(4.0, floor((frame.size.height - 18.0) * 0.5), MAX(8.0, frame.size.width - 8.0), 18.0);
    [CATransaction commit];
}

- (void)setTitle:(NSString *)title {
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    self.titleLayer.string = title ?: @"";
    [CATransaction commit];
}

- (void)applyThemeDark:(BOOL)dark {
    self.darkTheme = dark;
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    if (self.primary) {
        self.layer.backgroundColor = [NSColor colorWithRed:0.12 green:0.50 blue:0.96 alpha:0.95].CGColor;
        self.layer.borderColor = [NSColor colorWithRed:0.28 green:0.64 blue:1.0 alpha:0.65].CGColor;
        self.titleLayer.foregroundColor = [NSColor whiteColor].CGColor;
    } else if (self.danger) {
        self.layer.backgroundColor = (dark
            ? [NSColor colorWithRed:0.86 green:0.22 blue:0.24 alpha:0.30]
            : [NSColor colorWithRed:0.86 green:0.20 blue:0.22 alpha:0.12]).CGColor;
        self.layer.borderColor = (dark
            ? [NSColor colorWithRed:1.0 green:0.42 blue:0.44 alpha:0.42]
            : [NSColor colorWithRed:0.86 green:0.20 blue:0.22 alpha:0.28]).CGColor;
        self.titleLayer.foregroundColor = (dark
            ? [NSColor colorWithRed:1.0 green:0.58 blue:0.60 alpha:1.0]
            : [NSColor colorWithRed:0.78 green:0.14 blue:0.16 alpha:1.0]).CGColor;
    } else {
        self.layer.backgroundColor = (dark
            ? [NSColor colorWithWhite:1.0 alpha:0.12]
            : [NSColor colorWithWhite:0.0 alpha:0.06]).CGColor;
        self.layer.borderColor = (dark
            ? [NSColor colorWithWhite:1.0 alpha:0.20]
            : [NSColor colorWithWhite:0.0 alpha:0.14]).CGColor;
        self.titleLayer.foregroundColor = (dark ? [NSColor colorWithWhite:0.95 alpha:1.0] : [NSColor colorWithWhite:0.14 alpha:1.0]).CGColor;
    }
    [CATransaction commit];
}

- (void)mouseUp:(NSEvent *)event {
    NSPoint p = [self convertPoint:event.locationInWindow fromView:nil];
    if (NSPointInRect(p, self.bounds) && self.target && self.action) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Warc-performSelector-leaks"
        [self.target performSelector:self.action withObject:self];
#pragma clang diagnostic pop
    }
}
@end

// Non-activating floating NSPanel by default: never steals foreground app or menu bar focus.
// Temporarily permits key focus ONLY while the user is actively typing in the inline NSTextField
// (enabling full CJK/Chinese IME composition, arrow keys, selection, and clipboard shortcuts),
// and immediately restores focus to the previously active application on submit, Escape, or blur.
@interface KlausCompanionPanel : NSPanel
@property(nonatomic, assign) BOOL allowsKeyInput;
@end

@implementation KlausCompanionPanel
- (BOOL)canBecomeKeyWindow { return self.allowsKeyInput; }
- (BOOL)canBecomeMainWindow { return NO; }
@end

static CGFloat KlausMeasureCoreTextWidth(NSString *text, NSFont *font) {
    if (!text.length || !font) return 0.0;
    CTFontRef ctFont = (__bridge CTFontRef)font;
    NSDictionary *attrs = @{(__bridge id)kCTFontAttributeName: (__bridge id)ctFont};
    NSAttributedString *attr = [[NSAttributedString alloc] initWithString:text attributes:attrs];
    CTLineRef line = CTLineCreateWithAttributedString((__bridge CFAttributedStringRef)attr);
    if (!line) return 0.0;
    double w = CTLineGetTypographicBounds(line, NULL, NULL, NULL);
    CFRelease(line);
    return (CGFloat)fmax(0.0, w);
}

// Lightweight AppKit NSTextInputClient view delivering full native macOS CJK/Chinese/Japanese/Korean
// IME composition (marked text underline, system candidate popup placement via firstRectForCharacterRange,
// Enter-to-commit candidate, Cmd+V/C/X/A/Z, Backspace, cursor navigation) without pulling in
// NSTextView/TextKit2/SpellChecker (+26 MB RSS).
@interface KlausImeInputView : NSView <NSTextInputClient>
@property(nonatomic, strong) NSMutableString *storage;
@property(nonatomic, copy) NSString *markedText;
@property(nonatomic, assign) NSRange markedSelectedRange;
@property(nonatomic, assign) NSUInteger cursorIndex;
@property(nonatomic, assign) NSRange selectionRange;
@property(nonatomic, copy) NSString *placeholderString;
@property(nonatomic, assign) BOOL darkTheme;
@property(nonatomic, assign) BOOL inputFocused;
@property(nonatomic, strong) CALayer *selectionHighlightLayer;
@property(nonatomic, strong) CATextLayer *textLayer;
@property(nonatomic, strong) CALayer *caretLayer;
@property(nonatomic, strong) NSMutableArray<NSString *> *undoStack;
@property(nonatomic, copy, nullable) void (^onRequestFocus)(void);
@property(nonatomic, copy, nullable) void (^onTextChanged)(NSString *text);
@property(nonatomic, copy, nullable) void (^onSubmit)(void);
@property(nonatomic, copy, nullable) void (^onEscape)(void);
- (NSString *)stringValue;
- (void)setStringValue:(NSString *)value;
- (void)selectAllText;
- (void)discardMarkedText;
- (void)refreshAppearance;
@end

@implementation KlausImeInputView
- (instancetype)initWithFrame:(NSRect)frame {
    self = [super initWithFrame:frame];
    if (!self) return nil;
    self.wantsLayer = YES;
    self.layerContentsRedrawPolicy = NSViewLayerContentsRedrawNever;
    _storage = [NSMutableString string];
    _markedText = @"";
    _markedSelectedRange = NSMakeRange(0, 0);
    _cursorIndex = 0;
    _selectionRange = NSMakeRange(0, 0);
    _placeholderString = @"Speak or type...";
    _undoStack = [NSMutableArray array];

    CALayer *selLayer = [CALayer layer];
    selLayer.frame = CGRectZero;
    selLayer.cornerRadius = 3.0;
    selLayer.hidden = YES;
    [self.layer addSublayer:selLayer];
    _selectionHighlightLayer = selLayer;

    CATextLayer *tl = KlausMakeTextLayer(CGRectMake(0, 1, MAX(40.0, frame.size.width), 20.0), 13.5, NO, NO);
    [self.layer addSublayer:tl];
    _textLayer = tl;

    CALayer *caret = [CALayer layer];
    caret.frame = CGRectMake(0, 2, 1.8, 18.0);
    caret.cornerRadius = 0.9;
    caret.hidden = YES;
    [self.layer addSublayer:caret];
    _caretLayer = caret;
    return self;
}

- (BOOL)acceptsFirstResponder { return YES; }
- (BOOL)acceptsFirstMouse:(NSEvent *)event { (void)event; return YES; }

- (void)setFrame:(NSRect)frame {
    [super setFrame:frame];
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    self.textLayer.frame = CGRectMake(0, 1, MAX(40.0, frame.size.width), 20.0);
    [CATransaction commit];
    [self refreshAppearance];
}

- (NSString *)stringValue {
    return [self.storage copy];
}

- (void)setStringValue:(NSString *)value {
    NSString *next = value ?: @"";
    [self.storage setString:next];
    self.markedText = @"";
    self.markedSelectedRange = NSMakeRange(0, 0);
    self.cursorIndex = self.storage.length;
    self.selectionRange = NSMakeRange(self.cursorIndex, 0);
    [self refreshAppearance];
}

- (void)selectAllText {
    if (self.markedText.length > 0) {
        [self unmarkText];
    }
    self.selectionRange = NSMakeRange(0, self.storage.length);
    self.cursorIndex = self.storage.length;
    [self refreshAppearance];
}

- (void)discardMarkedText {
    if (self.markedText.length > 0) {
        self.markedText = @"";
        self.markedSelectedRange = NSMakeRange(0, 0);
        [self refreshAppearance];
    }
}

- (NSRange)clampedSelectionRange {
    NSUInteger len = self.storage.length;
    NSUInteger loc = MIN(self.selectionRange.location, len);
    NSUInteger selLen = MIN(self.selectionRange.length, len - loc);
    return NSMakeRange(loc, selLen);
}

- (NSString *)combinedLogicalString {
    if (self.markedText.length == 0) return [self.storage copy];
    NSUInteger idx = MIN(self.cursorIndex, self.storage.length);
    NSString *before = [self.storage substringToIndex:idx];
    NSString *after = [self.storage substringFromIndex:idx];
    return [[before stringByAppendingString:self.markedText] stringByAppendingString:after];
}

- (void)pushUndoSnapshot {
    NSString *snap = [self.storage copy];
    if (self.undoStack.count == 0 || ![self.undoStack.lastObject isEqualToString:snap]) {
        [self.undoStack addObject:snap];
        if (self.undoStack.count > 24) [self.undoStack removeObjectAtIndex:0];
    }
}

- (void)mouseDown:(NSEvent *)event {
    (void)event;
    if (self.onRequestFocus) self.onRequestFocus();
}

- (void)keyDown:(NSEvent *)event {
    [self interpretKeyEvents:@[event]];
}

- (BOOL)performKeyEquivalent:(NSEvent *)event {
    if (!self.inputFocused) return NO;
    NSEventModifierFlags flags = event.modifierFlags & NSEventModifierFlagDeviceIndependentFlagsMask;
    if ((flags & NSEventModifierFlagCommand) == 0) return NO;
    NSString *chars = [event.charactersIgnoringModifiers lowercaseString];
    if ([chars isEqualToString:@"v"]) {
        NSString *pasted = [[NSPasteboard generalPasteboard] stringForType:NSPasteboardTypeString];
        if (pasted.length > 0) {
            NSString *clean = [[pasted componentsSeparatedByCharactersInSet:[NSCharacterSet newlineCharacterSet]] componentsJoinedByString:@" "];
            [self insertText:clean replacementRange:NSMakeRange(NSNotFound, 0)];
        }
        return YES;
    }
    if ([chars isEqualToString:@"c"]) {
        if (self.storage.length > 0) {
            NSRange sel = [self clampedSelectionRange];
            NSString *copied = sel.length > 0 ? [self.storage substringWithRange:sel] : [self.storage copy];
            NSPasteboard *pb = [NSPasteboard generalPasteboard];
            [pb clearContents];
            [pb setString:copied forType:NSPasteboardTypeString];
        }
        return YES;
    }
    if ([chars isEqualToString:@"x"]) {
        if (self.storage.length > 0) {
            [self pushUndoSnapshot];
            NSRange sel = [self clampedSelectionRange];
            NSRange cutRange = sel.length > 0 ? sel : NSMakeRange(0, self.storage.length);
            NSString *cut = [self.storage substringWithRange:cutRange];
            NSPasteboard *pb = [NSPasteboard generalPasteboard];
            [pb clearContents];
            [pb setString:cut forType:NSPasteboardTypeString];
            [self.storage deleteCharactersInRange:cutRange];
            self.cursorIndex = cutRange.location;
            self.selectionRange = NSMakeRange(self.cursorIndex, 0);
            self.markedText = @"";
            self.markedSelectedRange = NSMakeRange(0, 0);
            [self refreshAppearance];
            if (self.onTextChanged) self.onTextChanged([self.storage copy]);
        }
        return YES;
    }
    if ([chars isEqualToString:@"a"]) {
        [self selectAllText];
        return YES;
    }
    if ([chars isEqualToString:@"z"]) {
        if (self.undoStack.count > 0) {
            NSString *prev = self.undoStack.lastObject;
            [self.undoStack removeLastObject];
            [self.storage setString:prev ?: @""];
            self.cursorIndex = self.storage.length;
            self.selectionRange = NSMakeRange(self.cursorIndex, 0);
            self.markedText = @"";
            self.markedSelectedRange = NSMakeRange(0, 0);
            [self refreshAppearance];
            if (self.onTextChanged) self.onTextChanged([self.storage copy]);
        }
        return YES;
    }
    if (event.keyCode == 51) {
        if (self.storage.length > 0) {
            [self pushUndoSnapshot];
            [self.storage setString:@""];
            self.cursorIndex = 0;
            self.selectionRange = NSMakeRange(0, 0);
            self.markedText = @"";
            self.markedSelectedRange = NSMakeRange(0, 0);
            [self refreshAppearance];
            if (self.onTextChanged) self.onTextChanged([self.storage copy]);
        }
        return YES;
    }
    return NO;
}

// --- NSTextInputClient ---

- (void)insertText:(id)string replacementRange:(NSRange)replacementRange {
    NSString *plain = [string isKindOfClass:NSAttributedString.class]
        ? [(NSAttributedString *)string string]
        : ([string isKindOfClass:NSString.class] ? (NSString *)string : @"");
    self.markedText = @"";
    self.markedSelectedRange = NSMakeRange(0, 0);
    NSRange activeSel = [self clampedSelectionRange];
    if (plain.length > 0 || activeSel.length > 0) {
        [self pushUndoSnapshot];
        NSUInteger idx = MIN(self.cursorIndex, self.storage.length);
        if (replacementRange.location != NSNotFound && replacementRange.location <= self.storage.length) {
            NSUInteger len = MIN(replacementRange.length, self.storage.length - replacementRange.location);
            [self.storage replaceCharactersInRange:NSMakeRange(replacementRange.location, len) withString:plain];
            idx = replacementRange.location + plain.length;
        } else if (activeSel.length > 0) {
            [self.storage replaceCharactersInRange:activeSel withString:plain];
            idx = activeSel.location + plain.length;
        } else {
            if (self.storage.length + plain.length <= 2000) {
                [self.storage insertString:plain atIndex:idx];
                idx += plain.length;
            }
        }
        self.cursorIndex = MIN(idx, self.storage.length);
        self.selectionRange = NSMakeRange(self.cursorIndex, 0);
    }
    [self refreshAppearance];
    if (self.onTextChanged) self.onTextChanged([self.storage copy]);
}

- (void)setMarkedText:(id)string selectedRange:(NSRange)selectedRange replacementRange:(NSRange)replacementRange {
    NSString *plain = [string isKindOfClass:NSAttributedString.class]
        ? [(NSAttributedString *)string string]
        : ([string isKindOfClass:NSString.class] ? (NSString *)string : @"");
    if (replacementRange.location != NSNotFound && replacementRange.location <= self.storage.length) {
        NSUInteger len = MIN(replacementRange.length, self.storage.length - replacementRange.location);
        if (len > 0) {
            [self pushUndoSnapshot];
            [self.storage deleteCharactersInRange:NSMakeRange(replacementRange.location, len)];
        }
        self.cursorIndex = replacementRange.location;
    } else {
        NSRange activeSel = [self clampedSelectionRange];
        if (activeSel.length > 0) {
            [self pushUndoSnapshot];
            [self.storage deleteCharactersInRange:activeSel];
            self.cursorIndex = activeSel.location;
        }
    }
    self.selectionRange = NSMakeRange(MIN(self.cursorIndex, self.storage.length), 0);
    self.markedText = plain ?: @"";
    NSUInteger mLen = self.markedText.length;
    NSUInteger sLoc = MIN(selectedRange.location, mLen);
    NSUInteger sLen = MIN(selectedRange.length, mLen - sLoc);
    self.markedSelectedRange = NSMakeRange(sLoc, sLen);
    [self refreshAppearance];
}

- (void)unmarkText {
    if (self.markedText.length > 0) {
        // Per AppKit NSTextInputClient contract, unmarkText commits the currently marked
        // text into the backing storage rather than silently discarding it.
        NSString *committed = [self.markedText copy];
        self.markedText = @"";
        self.markedSelectedRange = NSMakeRange(0, 0);
        [self pushUndoSnapshot];
        NSUInteger idx = MIN(self.cursorIndex, self.storage.length);
        if (self.storage.length + committed.length <= 2000) {
            [self.storage insertString:committed atIndex:idx];
            idx += committed.length;
        }
        self.cursorIndex = MIN(idx, self.storage.length);
        self.selectionRange = NSMakeRange(self.cursorIndex, 0);
        [self refreshAppearance];
        if (self.onTextChanged) self.onTextChanged([self.storage copy]);
    }
}

- (BOOL)hasMarkedText {
    return self.markedText.length > 0;
}

- (NSRange)markedRange {
    if (self.markedText.length == 0) return NSMakeRange(NSNotFound, 0);
    return NSMakeRange(MIN(self.cursorIndex, self.storage.length), self.markedText.length);
}

- (NSRange)selectedRange {
    if (self.markedText.length > 0) {
        NSUInteger base = MIN(self.cursorIndex, self.storage.length);
        NSUInteger loc = MIN(self.markedSelectedRange.location, self.markedText.length);
        NSUInteger len = MIN(self.markedSelectedRange.length, self.markedText.length - loc);
        return NSMakeRange(base + loc, len);
    }
    return [self clampedSelectionRange];
}

- (nullable NSAttributedString *)attributedSubstringForProposedRange:(NSRange)range actualRange:(nullable NSRangePointer)actualRange {
    NSString *full = [self combinedLogicalString];
    if (range.location >= full.length) return nil;
    NSUInteger len = MIN(range.length, full.length - range.location);
    NSRange clamped = NSMakeRange(range.location, len);
    if (actualRange) *actualRange = clamped;
    return [[NSAttributedString alloc] initWithString:[full substringWithRange:clamped]];
}

- (NSArray<NSAttributedStringKey> *)validAttributesForMarkedText {
    return @[NSUnderlineStyleAttributeName, NSForegroundColorAttributeName];
}

- (NSRect)firstRectForCharacterRange:(NSRange)range actualRange:(nullable NSRangePointer)actualRange {
    NSString *full = [self combinedLogicalString];
    NSUInteger pos = range.location == NSNotFound ? MIN(self.cursorIndex, full.length) : MIN(range.location, full.length);
    if (actualRange) *actualRange = NSMakeRange(pos, 0);
    NSFont *font = [NSFont fontWithName:KlausBodyFont().fontName size:13.5] ?: KlausBodyFont();
    NSString *prefix = [full substringToIndex:pos];
    CGFloat xOff = fmin(self.bounds.size.width - 8.0, KlausMeasureCoreTextWidth(prefix, font));
    NSRect localRect = NSMakeRect(xOff, 2.0, 2.0, 18.0);
    NSRect winRect = [self convertRect:localRect toView:nil];
    return self.window ? [self.window convertRectToScreen:winRect] : winRect;
}

- (NSUInteger)characterIndexForPoint:(NSPoint)point {
    (void)point;
    return MIN(self.cursorIndex, self.storage.length);
}

- (void)doCommandBySelector:(SEL)selector {
    if (selector == @selector(insertNewline:) || selector == @selector(insertNewlineIgnoringFieldEditor:)) {
        if ([self hasMarkedText]) {
            [self unmarkText];
            return;
        }
        if (self.onSubmit) self.onSubmit();
        return;
    }
    if (selector == @selector(cancelOperation:)) {
        if ([self hasMarkedText]) {
            [self discardMarkedText];
            return;
        }
        if (self.onEscape) self.onEscape();
        return;
    }
    if (selector == @selector(deleteBackward:)) {
        if ([self hasMarkedText]) {
            NSRange rng = [self.markedText rangeOfComposedCharacterSequenceAtIndex:self.markedText.length - 1];
            self.markedText = [self.markedText substringToIndex:rng.location];
            self.markedSelectedRange = NSMakeRange(self.markedText.length, 0);
            [self refreshAppearance];
            return;
        }
        NSRange sel = [self clampedSelectionRange];
        if (sel.length > 0) {
            [self pushUndoSnapshot];
            [self.storage deleteCharactersInRange:sel];
            self.cursorIndex = sel.location;
            self.selectionRange = NSMakeRange(self.cursorIndex, 0);
            [self refreshAppearance];
            if (self.onTextChanged) self.onTextChanged([self.storage copy]);
            return;
        }
        if (self.cursorIndex > 0 && self.storage.length > 0) {
            [self pushUndoSnapshot];
            NSUInteger idx = MIN(self.cursorIndex, self.storage.length);
            NSRange rng = [self.storage rangeOfComposedCharacterSequenceAtIndex:idx - 1];
            [self.storage deleteCharactersInRange:rng];
            self.cursorIndex = rng.location;
            self.selectionRange = NSMakeRange(self.cursorIndex, 0);
            [self refreshAppearance];
            if (self.onTextChanged) self.onTextChanged([self.storage copy]);
        }
        return;
    }
    if (selector == @selector(deleteForward:)) {
        NSRange sel = [self clampedSelectionRange];
        if (sel.length > 0) {
            [self pushUndoSnapshot];
            [self.storage deleteCharactersInRange:sel];
            self.cursorIndex = sel.location;
            self.selectionRange = NSMakeRange(self.cursorIndex, 0);
            [self refreshAppearance];
            if (self.onTextChanged) self.onTextChanged([self.storage copy]);
            return;
        }
        if (self.cursorIndex < self.storage.length) {
            [self pushUndoSnapshot];
            NSRange rng = [self.storage rangeOfComposedCharacterSequenceAtIndex:self.cursorIndex];
            [self.storage deleteCharactersInRange:rng];
            self.selectionRange = NSMakeRange(self.cursorIndex, 0);
            [self refreshAppearance];
            if (self.onTextChanged) self.onTextChanged([self.storage copy]);
        }
        return;
    }
    if (selector == @selector(moveLeft:)) {
        NSRange sel = [self clampedSelectionRange];
        if (sel.length > 0) {
            self.cursorIndex = sel.location;
            self.selectionRange = NSMakeRange(self.cursorIndex, 0);
            [self refreshAppearance];
        } else if (self.cursorIndex > 0) {
            NSRange rng = [self.storage rangeOfComposedCharacterSequenceAtIndex:self.cursorIndex - 1];
            self.cursorIndex = rng.location;
            self.selectionRange = NSMakeRange(self.cursorIndex, 0);
            [self refreshAppearance];
        }
        return;
    }
    if (selector == @selector(moveRight:)) {
        NSRange sel = [self clampedSelectionRange];
        if (sel.length > 0) {
            self.cursorIndex = NSMaxRange(sel);
            self.selectionRange = NSMakeRange(self.cursorIndex, 0);
            [self refreshAppearance];
        } else if (self.cursorIndex < self.storage.length) {
            NSRange rng = [self.storage rangeOfComposedCharacterSequenceAtIndex:self.cursorIndex];
            self.cursorIndex = NSMaxRange(rng);
            self.selectionRange = NSMakeRange(self.cursorIndex, 0);
            [self refreshAppearance];
        }
        return;
    }
    if (selector == @selector(moveToBeginningOfLine:) || selector == @selector(moveToBeginningOfDocument:)) {
        self.cursorIndex = 0;
        self.selectionRange = NSMakeRange(0, 0);
        [self refreshAppearance];
        return;
    }
    if (selector == @selector(moveToEndOfLine:) || selector == @selector(moveToEndOfDocument:)) {
        self.cursorIndex = self.storage.length;
        self.selectionRange = NSMakeRange(self.cursorIndex, 0);
        [self refreshAppearance];
        return;
    }
}

- (void)refreshAppearance {
    BOOL dark = self.darkTheme;
    BOOL hasContent = (self.storage.length > 0 || self.markedText.length > 0);
    NSFont *font = [NSFont fontWithName:KlausBodyFont().fontName size:13.5] ?: KlausBodyFont();
    NSColor *textColor = dark ? [NSColor colorWithWhite:0.97 alpha:1.0] : [NSColor colorWithWhite:0.08 alpha:1.0];
    NSColor *phColor = dark ? [NSColor colorWithWhite:0.74 alpha:0.86] : [NSColor colorWithWhite:0.27 alpha:0.94];

    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    NSRange sel = [self clampedSelectionRange];
    if (self.inputFocused && sel.length > 0 && self.markedText.length == 0) {
        CGFloat x0 = KlausMeasureCoreTextWidth([self.storage substringToIndex:sel.location], font);
        CGFloat x1 = KlausMeasureCoreTextWidth([self.storage substringToIndex:NSMaxRange(sel)], font);
        CGFloat maxW = MAX(0.0, self.bounds.size.width - x0);
        self.selectionHighlightLayer.hidden = NO;
        self.selectionHighlightLayer.frame = CGRectMake(x0, 2.0, fmin(maxW, MAX(4.0, x1 - x0)), 18.0);
        self.selectionHighlightLayer.backgroundColor = (dark
            ? [NSColor colorWithRed:0.24 green:0.56 blue:0.96 alpha:0.40]
            : [NSColor colorWithRed:0.16 green:0.52 blue:0.96 alpha:0.24]).CGColor;
    } else {
        self.selectionHighlightLayer.hidden = YES;
    }

    if (!hasContent) {
        self.textLayer.string = self.placeholderString ?: @"Speak or type...";
        self.textLayer.foregroundColor = phColor.CGColor;
    } else if (self.markedText.length > 0) {
        NSUInteger idx = MIN(self.cursorIndex, self.storage.length);
        NSString *before = [self.storage substringToIndex:idx];
        NSString *after = [self.storage substringFromIndex:idx];
        NSMutableAttributedString *attr = [[NSMutableAttributedString alloc] init];
        NSDictionary *baseAttrs = @{NSFontAttributeName: font, NSForegroundColorAttributeName: textColor};
        NSDictionary *markedAttrs = @{
            NSFontAttributeName: font,
            NSForegroundColorAttributeName: textColor,
            NSUnderlineStyleAttributeName: @(NSUnderlineStyleSingle),
        };
        if (before.length > 0) [attr appendAttributedString:[[NSAttributedString alloc] initWithString:before attributes:baseAttrs]];
        [attr appendAttributedString:[[NSAttributedString alloc] initWithString:self.markedText attributes:markedAttrs]];
        if (after.length > 0) [attr appendAttributedString:[[NSAttributedString alloc] initWithString:after attributes:baseAttrs]];
        self.textLayer.string = attr;
    } else {
        self.textLayer.string = [self.storage copy];
        self.textLayer.foregroundColor = textColor.CGColor;
    }

    self.caretLayer.hidden = (!self.inputFocused || sel.length > 0);
    if (self.inputFocused && sel.length == 0) {
        self.caretLayer.backgroundColor = (dark
            ? [NSColor colorWithRed:0.36 green:0.76 blue:1.0 alpha:0.95]
            : [NSColor colorWithRed:0.08 green:0.48 blue:0.96 alpha:0.95]).CGColor;
        NSUInteger idx = MIN(self.cursorIndex, self.storage.length);
        NSString *prefix = [[self.storage substringToIndex:idx] stringByAppendingString:(self.markedText ?: @"")];
        CGFloat textW = KlausMeasureCoreTextWidth(prefix, font);
        CGFloat maxX = MAX(0.0, self.bounds.size.width - 3.0);
        self.caretLayer.frame = CGRectMake(fmin(maxX, ceil(textW) + 1.0), 2.0, 1.8, 18.0);
    }
    [CATransaction commit];
}
@end

static NSImage *KlausRoundedMaskImage(NSSize size, CGFloat radius) {
    CGFloat w = fmax(2.0, ceil(size.width));
    CGFloat h = fmax(2.0, ceil(size.height));
    CGFloat r = fmin(radius, fmin(w, h) * 0.5);
    NSImage *img = [NSImage imageWithSize:NSMakeSize(w, h) flipped:NO drawingHandler:^BOOL(NSRect dstRect) {
        [[NSColor blackColor] setFill];
        [[NSBezierPath bezierPathWithRoundedRect:dstRect xRadius:r yRadius:r] fill];
        return YES;
    }];
    img.template = YES;
    return img;
}

typedef NS_ENUM(NSInteger, KlausIconKind) {
    KlausIconMic = 0,
    KlausIconMicSlash,
    KlausIconPause,
    KlausIconPlay,
    KlausIconStop,
    KlausIconHangup,
    KlausIconChevronDown,
    KlausIconChevronUp,
    KlausIconSend,
    KlausIconUndo,
    KlausIconClose,
};

// Crisp Retina vector icon button matching macOS SF Symbol geometry with zero CoreUI overhead,
// native hover tooltips, and NSAccessibilityButtonRole semantics.
@interface KlausIconButton : NSView
@property(nonatomic, assign) KlausIconKind iconKind;
@property(nonatomic, assign) BOOL danger;
@property(nonatomic, assign) BOOL accent;
@property(nonatomic, assign) BOOL activeState;
@property(nonatomic, assign) BOOL darkTheme;
@property(nonatomic, assign) BOOL hovered;
@property(nonatomic, assign) BOOL pressed;
@property(nonatomic, weak, nullable) id target;
@property(nonatomic, assign, nullable) SEL action;
@property(nonatomic, strong, nullable) NSTrackingArea *hoverArea;
- (instancetype)initWithIcon:(KlausIconKind)kind target:(id)target action:(SEL)action;
- (void)applyThemeDark:(BOOL)dark;
@end

@implementation KlausIconButton
- (instancetype)initWithIcon:(KlausIconKind)kind target:(id)target action:(SEL)action {
    self = [super initWithFrame:NSMakeRect(0, 0, 28, 28)];
    if (self) {
        self.iconKind = kind;
        self.target = target;
        self.action = action;
        self.wantsLayer = YES;
        self.layer.cornerRadius = 14.0;
        self.layer.masksToBounds = YES;
        [self setAccessibilityRole:NSAccessibilityButtonRole];
    }
    return self;
}

- (BOOL)isFlipped { return NO; }
- (BOOL)acceptsFirstMouse:(NSEvent *)event { (void)event; return YES; }

- (void)updateTrackingAreas {
    [super updateTrackingAreas];
    if (self.hoverArea) [self removeTrackingArea:self.hoverArea];
    self.hoverArea = [[NSTrackingArea alloc] initWithRect:self.bounds
        options:(NSTrackingMouseEnteredAndExited | NSTrackingActiveAlways | NSTrackingInVisibleRect)
        owner:self userInfo:nil];
    [self addTrackingArea:self.hoverArea];
}

- (void)setFrame:(NSRect)frame {
    [super setFrame:frame];
    self.layer.cornerRadius = MIN(frame.size.width, frame.size.height) * 0.5;
}

- (void)mouseEntered:(NSEvent *)event { (void)event; self.hovered = YES; [self applyThemeDark:self.darkTheme]; [self setNeedsDisplay:YES]; }
- (void)mouseExited:(NSEvent *)event { (void)event; self.hovered = NO; self.pressed = NO; [self applyThemeDark:self.darkTheme]; [self setNeedsDisplay:YES]; }
- (void)mouseDown:(NSEvent *)event { (void)event; self.pressed = YES; [self applyThemeDark:self.darkTheme]; [self setNeedsDisplay:YES]; }
- (void)mouseUp:(NSEvent *)event {
    BOOL wasPressed = self.pressed;
    self.pressed = NO;
    [self applyThemeDark:self.darkTheme];
    [self setNeedsDisplay:YES];
    NSPoint p = [self convertPoint:event.locationInWindow fromView:nil];
    if (wasPressed && NSPointInRect(p, self.bounds) && self.target && self.action) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Warc-performSelector-leaks"
        [self.target performSelector:self.action withObject:self];
#pragma clang diagnostic pop
    }
}

- (void)applyThemeDark:(BOOL)dark {
    self.darkTheme = dark;
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    if (self.danger) {
        CGFloat a = self.pressed ? 0.34 : (self.hovered ? 0.24 : 0.16);
        self.layer.backgroundColor = [NSColor colorWithRed:0.92 green:0.22 blue:0.22 alpha:a].CGColor;
        self.layer.borderWidth = 0.75;
        self.layer.borderColor = [NSColor colorWithRed:0.96 green:0.32 blue:0.30 alpha:(dark ? 0.44 : 0.34)].CGColor;
    } else if (self.accent) {
        CGFloat a = self.pressed ? 0.96 : (self.hovered ? 0.92 : 0.88);
        self.layer.backgroundColor = [NSColor colorWithRed:0.08 green:0.50 blue:0.98 alpha:a].CGColor;
        self.layer.borderWidth = 0.0;
    } else if (self.activeState) {
        CGFloat a = self.pressed ? 0.30 : (self.hovered ? 0.24 : 0.18);
        self.layer.backgroundColor = [NSColor colorWithRed:0.08 green:0.54 blue:0.98 alpha:a].CGColor;
        self.layer.borderWidth = 0.75;
        self.layer.borderColor = [NSColor colorWithRed:0.12 green:0.58 blue:0.98 alpha:0.42].CGColor;
    } else {
        CGFloat a = self.pressed ? (dark ? 0.22 : 0.16) : (self.hovered ? (dark ? 0.14 : 0.09) : 0.0);
        self.layer.backgroundColor = (dark ? [NSColor colorWithWhite:1.0 alpha:a] : [NSColor colorWithWhite:0.0 alpha:a]).CGColor;
        self.layer.borderWidth = 0.0;
    }
    [CATransaction commit];
    [self setNeedsDisplay:YES];
}

- (void)drawRect:(NSRect)dirtyRect {
    (void)dirtyRect;
    CGContextRef ctx = NSGraphicsContext.currentContext.CGContext;
    if (!ctx) return;
    CGContextSaveGState(ctx);
    CGContextSetAllowsAntialiasing(ctx, true);
    CGContextSetShouldAntialias(ctx, true);

    NSColor *fg = nil;
    if (self.accent) {
        fg = [NSColor whiteColor];
    } else if (self.danger) {
        fg = self.darkTheme
            ? [NSColor colorWithRed:1.0 green:0.42 blue:0.42 alpha:1.0]
            : [NSColor colorWithRed:0.84 green:0.14 blue:0.16 alpha:1.0];
    } else if (self.activeState) {
        fg = self.darkTheme
            ? [NSColor colorWithRed:0.38 green:0.78 blue:1.0 alpha:1.0]
            : [NSColor colorWithRed:0.04 green:0.44 blue:0.92 alpha:1.0];
    } else {
        fg = self.darkTheme
            ? [NSColor colorWithWhite:0.94 alpha:0.96]
            : [NSColor colorWithWhite:0.12 alpha:0.92];
    }
    [fg setStroke];
    [fg setFill];

    CGFloat cx = NSMidX(self.bounds);
    CGFloat cy = NSMidY(self.bounds);
    CGContextSetLineCap(ctx, kCGLineCapRound);
    CGContextSetLineJoin(ctx, kCGLineJoinRound);
    CGContextSetLineWidth(ctx, 1.75);

    switch (self.iconKind) {
        case KlausIconMic:
        case KlausIconMicSlash: {
            CGRect cap = CGRectMake(cx - 2.6, cy - 1.2, 5.2, 8.2);
            CGPathRef p = CGPathCreateWithRoundedRect(cap, 2.6, 2.6, NULL);
            CGContextAddPath(ctx, p);
            CGContextFillPath(ctx);
            CGPathRelease(p);
            CGContextBeginPath(ctx);
            CGContextAddArc(ctx, cx, cy + 1.0, 5.2, M_PI, 0.0, false);
            CGContextMoveToPoint(ctx, cx, cy - 4.2);
            CGContextAddLineToPoint(ctx, cx, cy - 6.6);
            CGContextMoveToPoint(ctx, cx - 2.8, cy - 6.6);
            CGContextAddLineToPoint(ctx, cx + 2.8, cy - 6.6);
            CGContextStrokePath(ctx);
            if (self.iconKind == KlausIconMicSlash) {
                CGContextSetLineWidth(ctx, 1.9);
                CGContextBeginPath(ctx);
                CGContextMoveToPoint(ctx, cx - 6.2, cy - 5.8);
                CGContextAddLineToPoint(ctx, cx + 6.2, cy + 6.6);
                CGContextStrokePath(ctx);
            }
            break;
        }
        case KlausIconPause: {
            CGPathRef l = CGPathCreateWithRoundedRect(CGRectMake(cx - 4.2, cy - 5.2, 3.0, 10.4), 1.2, 1.2, NULL);
            CGPathRef r = CGPathCreateWithRoundedRect(CGRectMake(cx + 1.2, cy - 5.2, 3.0, 10.4), 1.2, 1.2, NULL);
            CGContextAddPath(ctx, l); CGContextAddPath(ctx, r);
            CGContextFillPath(ctx);
            CGPathRelease(l); CGPathRelease(r);
            break;
        }
        case KlausIconPlay: {
            CGContextBeginPath(ctx);
            CGContextMoveToPoint(ctx, cx - 3.6, cy - 5.2);
            CGContextAddLineToPoint(ctx, cx + 5.2, cy);
            CGContextAddLineToPoint(ctx, cx - 3.6, cy + 5.2);
            CGContextClosePath(ctx);
            CGContextFillPath(ctx);
            break;
        }
        case KlausIconStop: {
            CGPathRef sq = CGPathCreateWithRoundedRect(CGRectMake(cx - 4.5, cy - 4.5, 9.0, 9.0), 2.2, 2.2, NULL);
            CGContextAddPath(ctx, sq);
            CGContextFillPath(ctx);
            CGPathRelease(sq);
            break;
        }
        case KlausIconHangup: {
            CGContextSetLineWidth(ctx, 2.2);
            CGContextBeginPath(ctx);
            CGContextMoveToPoint(ctx, cx - 6.5, cy - 1.5);
            CGContextAddQuadCurveToPoint(ctx, cx, cy + 4.8, cx + 6.5, cy - 1.5);
            CGContextStrokePath(ctx);
            CGContextFillEllipseInRect(ctx, CGRectMake(cx - 7.4, cy - 3.2, 3.2, 3.2));
            CGContextFillEllipseInRect(ctx, CGRectMake(cx + 4.2, cy - 3.2, 3.2, 3.2));
            break;
        }
        case KlausIconChevronDown: {
            CGContextBeginPath(ctx);
            CGContextMoveToPoint(ctx, cx - 4.8, cy + 2.0);
            CGContextAddLineToPoint(ctx, cx, cy - 2.8);
            CGContextAddLineToPoint(ctx, cx + 4.8, cy + 2.0);
            CGContextStrokePath(ctx);
            break;
        }
        case KlausIconChevronUp: {
            CGContextBeginPath(ctx);
            CGContextMoveToPoint(ctx, cx - 4.8, cy - 2.0);
            CGContextAddLineToPoint(ctx, cx, cy + 2.8);
            CGContextAddLineToPoint(ctx, cx + 4.8, cy - 2.0);
            CGContextStrokePath(ctx);
            break;
        }
        case KlausIconSend: {
            CGContextSetLineWidth(ctx, 1.9);
            CGContextBeginPath(ctx);
            CGContextMoveToPoint(ctx, cx, cy - 4.8);
            CGContextAddLineToPoint(ctx, cx, cy + 4.6);
            CGContextMoveToPoint(ctx, cx - 3.8, cy + 1.0);
            CGContextAddLineToPoint(ctx, cx, cy + 4.8);
            CGContextAddLineToPoint(ctx, cx + 3.8, cy + 1.0);
            CGContextStrokePath(ctx);
            break;
        }
        case KlausIconUndo: {
            CGContextSetLineWidth(ctx, 1.65);
            CGContextBeginPath(ctx);
            CGContextMoveToPoint(ctx, cx - 4.8, cy + 1.5);
            CGContextAddLineToPoint(ctx, cx - 1.6, cy + 4.6);
            CGContextMoveToPoint(ctx, cx - 4.8, cy + 1.5);
            CGContextAddLineToPoint(ctx, cx - 1.6, cy - 1.6);
            CGContextMoveToPoint(ctx, cx - 4.5, cy + 1.5);
            CGContextAddLineToPoint(ctx, cx + 2.2, cy + 1.5);
            CGContextAddArc(ctx, cx + 2.2, cy - 1.6, 3.1, M_PI_2, -M_PI_2, true);
            CGContextAddLineToPoint(ctx, cx - 1.0, cy - 4.7);
            CGContextStrokePath(ctx);
            break;
        }
        case KlausIconClose: {
            CGContextBeginPath(ctx);
            CGContextMoveToPoint(ctx, cx - 4.2, cy - 4.2);
            CGContextAddLineToPoint(ctx, cx + 4.2, cy + 4.2);
            CGContextMoveToPoint(ctx, cx + 4.2, cy - 4.2);
            CGContextAddLineToPoint(ctx, cx - 4.2, cy + 4.2);
            CGContextStrokePath(ctx);
            break;
        }
    }
    CGContextRestoreGState(ctx);
}
@end

// Draggable island surface supporting multi-display clamping and 3-anchor magnetic top snap.
@interface KlausIslandRootView : NSView
@property(nonatomic, assign) NSPoint dragStartScreen;
@property(nonatomic, assign) NSPoint dragStartOrigin;
@property(nonatomic, assign) BOOL draggingPanel;
@property(nonatomic, assign) BOOL dragMoved;
@property(nonatomic, copy, nullable) void (^onDragFinished)(NSRect visiblePanelRect, NSScreen * _Nullable screen);
@end

@implementation KlausIslandRootView
- (BOOL)acceptsFirstMouse:(NSEvent *)event { (void)event; return YES; }

- (void)mouseDown:(NSEvent *)event {
    if (!self.window) return;
    self.dragStartScreen = [NSEvent mouseLocation];
    self.dragStartOrigin = self.window.frame.origin;
    self.draggingPanel = YES;
    self.dragMoved = NO;
    (void)event;
}

- (void)mouseDragged:(NSEvent *)event {
    (void)event;
    if (!self.draggingPanel || !self.window) return;
    NSPoint cur = [NSEvent mouseLocation];
    CGFloat dx = cur.x - self.dragStartScreen.x;
    CGFloat dy = cur.y - self.dragStartScreen.y;
    if (!self.dragMoved && hypot(dx, dy) < 3.0) return;
    self.dragMoved = YES;

    NSRect f = self.window.frame;
    CGFloat nx = self.dragStartOrigin.x + dx;
    CGFloat ny = self.dragStartOrigin.y + dy;
    NSScreen *targetScr = PrimaryGlobalScreen();
    for (NSScreen *scr in NSScreen.screens) {
        if (NSPointInRect(cur, scr.frame)) { targetScr = scr; break; }
    }
    if (targetScr) {
        NSRect wa = targetScr.visibleFrame;
        CGFloat pad = kKlausIslandShadowPad;
        CGFloat visW = f.size.width - pad * 2.0;
        CGFloat visH = f.size.height - pad * 2.0;
        CGFloat minX = NSMinX(wa) - pad + 8.0;
        CGFloat maxX = NSMaxX(wa) - visW - pad - 8.0;
        CGFloat minY = NSMinY(wa) - pad + 8.0;
        CGFloat maxY = NSMaxY(wa) - visH - pad - 8.0;
        if (maxX >= minX) nx = fmin(maxX, fmax(minX, nx));
        if (maxY >= minY) ny = fmin(maxY, fmax(minY, ny));
    }
    [self.window setFrameOrigin:NSMakePoint(round(nx), round(ny))];
}

- (void)mouseUp:(NSEvent *)event {
    (void)event;
    BOOL moved = self.dragMoved;
    self.draggingPanel = NO;
    self.dragMoved = NO;
    if (!moved || !self.window || !self.onDragFinished) return;
    NSPoint cur = [NSEvent mouseLocation];
    NSScreen *targetScr = self.window.screen ?: PrimaryGlobalScreen();
    for (NSScreen *scr in NSScreen.screens) {
        if (NSPointInRect(cur, scr.frame)) { targetScr = scr; break; }
    }
    NSRect visRect = NSInsetRect(self.window.frame, kKlausIslandShadowPad, kKlausIslandShadowPad);
    self.onDragFinished(visRect, targetScr);
}
@end

// ---------------------------------------------------------------------------
// Unified Native AppKit + Metal Overlay Manager (demand-driven CVDisplayLink)
// ---------------------------------------------------------------------------

@interface KlausOverlayManager : NSObject <NSWindowDelegate> {
    dispatch_source_t _frameTimer;
}
@property(nonatomic, assign) BOOL displayLinkRunning;
@property(nonatomic, assign) CFTimeInterval lastTickTime;
@property(nonatomic, assign) NSUInteger totalRenderedFrames;
@property(nonatomic, assign) double measuredFps;
@property(nonatomic, assign) NSUInteger fpsWindowFrames;
@property(nonatomic, assign) CFTimeInterval fpsWindowStart;
@property(nonatomic, copy) NSString *themePref;
@property(nonatomic, assign) BOOL reducedMotion;

// Surface 1: Companion Island + Receipt Card
@property(nonatomic, strong, nullable) NSPanel *islandPanel;
@property(nonatomic, strong, nullable) KlausIslandRootView *islandRootView;
@property(nonatomic, strong, nullable) CALayer *islandShadowLayer;
@property(nonatomic, strong, nullable) CALayer *islandClipLayer;
@property(nonatomic, strong, nullable) CALayer *islandBackdropLayer;
@property(nonatomic, strong, nullable) NSView *islandPublicGlassView;
@property(nonatomic, copy) NSString *islandBlurEngine;
@property(nonatomic, strong, nullable) CALayer *islandTintLayer;
@property(nonatomic, strong, nullable) CALayer *islandBorderLayer;
@property(nonatomic, strong, nullable) NSView *islandContainer;
@property(nonatomic, strong, nullable) KlausHaloView *islandHaloView;
@property(nonatomic, strong, nullable) KlausTextView *islandLabel;
@property(nonatomic, strong, nullable) KlausIconButton *islandMicBtn;
@property(nonatomic, strong, nullable) KlausIconButton *islandPauseBtn;
@property(nonatomic, strong, nullable) KlausIconButton *islandStopBtn;
@property(nonatomic, strong, nullable) KlausIconButton *islandExpandBtn;
@property(nonatomic, strong, nullable) KlausIconButton *islandCloseBtn;
@property(nonatomic, strong, nullable) NSView *islandComposerBox;
@property(nonatomic, strong, nullable) KlausImeInputView *islandTextField;
@property(nonatomic, assign) BOOL islandInputFocused;
@property(nonatomic, strong, nullable) NSRunningApplication *previousFocusedApp;
@property(nonatomic, strong, nullable) KlausIconButton *islandSendBtn;
@property(nonatomic, strong, nullable) NSView *islandReplyBox;
@property(nonatomic, strong, nullable) CALayer *islandReplyDivider;
@property(nonatomic, strong, nullable) CATextLayer *islandReplyTextLayer;
@property(nonatomic, strong, nullable) KlausIconButton *islandUndoBtn;
@property(nonatomic, strong, nullable) KlausIconButton *islandDismissReplyBtn;
@property(nonatomic, assign) BOOL islandActive;
@property(nonatomic, assign) BOOL islandAnimating;
@property(nonatomic, assign) BOOL islandDarkTheme;
@property(nonatomic, assign) BOOL islandVoiceActive;
@property(nonatomic, assign) BOOL islandMuted;
@property(nonatomic, assign) BOOL islandCanPause;
@property(nonatomic, assign) BOOL islandCanStop;
@property(nonatomic, assign) BOOL islandCanUndo;
@property(nonatomic, assign) BOOL islandGlassApplied;
@property(nonatomic, copy) NSString *islandForm;
@property(nonatomic, copy) NSString *islandPhase;
@property(nonatomic, copy) NSString *islandLang;
@property(nonatomic, copy) NSString *islandPlaceholder;
@property(nonatomic, strong) NSMutableString *islandDraftText;
@property(nonatomic, copy) NSString *islandReplyText;
@property(nonatomic, assign) CFTimeInterval islandLastEscAt;
@property(nonatomic, assign) NSInteger pointerPassthroughDepth;
@property(nonatomic, assign) NSUInteger pointerPassthroughCount;
@property(nonatomic, assign) BOOL passthroughSavedIgnoresMouse;
@property(nonatomic, assign) double passthroughSavedAlpha;
@property(nonatomic, assign) BOOL passthroughDimmed;

@property(nonatomic, strong, nullable) NSView *receiptOverlayView;
@property(nonatomic, strong, nullable) KlausTextView *receiptTitle;
@property(nonatomic, strong, nullable) KlausTextView *receiptBody;
@property(nonatomic, assign) BOOL receiptActive;
@property(nonatomic, assign) uint64_t receiptDismissGen;

// Surface 2: Pointer Overlay
@property(nonatomic, strong, nullable) NSPanel *pointerPanel;
@property(nonatomic, strong, nullable) KlausPointerView *pointerView;
@property(nonatomic, assign) BOOL pointerActive;

// Surface 3: Guide / Ink Overlay
@property(nonatomic, strong, nullable) NSPanel *guidePanel;
@property(nonatomic, strong, nullable) KlausInkView *guideInkView;
@property(nonatomic, strong) NSMutableArray<NSView *> *guidePlatterViews;
@property(nonatomic, assign) BOOL guideActive;

// Shared non-Metal dialog panel & single backdrop/shadow surface (mutually exclusive Confirm Pill & Permission Guide)
@property(nonatomic, strong, nullable) NSPanel *dialogPanel;
@property(nonatomic, strong, nullable) CALayer *dialogShadowLayer;
@property(nonatomic, strong, nullable) CALayer *dialogClipLayer;
@property(nonatomic, strong, nullable) CALayer *dialogBackdropLayer;
@property(nonatomic, strong, nullable) CALayer *dialogTintLayer;

// Surface 4: Confirm Pill (hosted inside dialogPanel)
@property(nonatomic, strong, nullable) NSView *confirmContainer;
@property(nonatomic, strong, nullable) CALayer *confirmRingLayer;
@property(nonatomic, strong, nullable) CATextLayer *confirmTitleLayer;
@property(nonatomic, strong, nullable) CATextLayer *confirmTimerLayer;
@property(nonatomic, copy, nullable) NSString *confirmRequestId;
@property(nonatomic, assign) CFTimeInterval confirmDeadline;
@property(nonatomic, assign) double confirmDurationSec;
@property(nonatomic, assign) BOOL confirmActive;
@property(nonatomic, assign) BOOL confirmDarkTheme;
@property(nonatomic, strong, nullable) id confirmKeyMonitor;

// Surface 5: Permission Guide (hosted inside dialogPanel)
@property(nonatomic, strong, nullable) NSView *permContainer;
@property(nonatomic, strong, nullable) CATextLayer *permTitleLayer;
@property(nonatomic, strong, nullable) CATextLayer *permSubtitleLayer;
@property(nonatomic, strong, nullable) CATextLayer *permDragLabelLayer;
@property(nonatomic, strong, nullable) CATextLayer *permAxTitleLayer;
@property(nonatomic, strong, nullable) CATextLayer *permAxValueLayer;
@property(nonatomic, strong, nullable) CATextLayer *permSrTitleLayer;
@property(nonatomic, strong, nullable) CATextLayer *permSrValueLayer;
@property(nonatomic, strong, nullable) CATextLayer *permMicTitleLayer;
@property(nonatomic, strong, nullable) CATextLayer *permMicValueLayer;
@property(nonatomic, strong, nullable) KlausDraggableAppView *permDragView;
@property(nonatomic, copy, nullable) NSString *permFocusedKind;
@property(nonatomic, assign) BOOL permActive;

+ (instancetype)shared;
- (void)tickOnMainThread;
- (void)hideConfirmPill;
@end

static void KlausUpdateConfirmRingLayer(CALayer *layer, CGFloat progress, BOOL dark) {
    if (!layer) return;
    CAShapeLayer *track = nil;
    CAShapeLayer *arc = nil;
    if (layer.sublayers.count >= 2
        && [layer.sublayers[0] isKindOfClass:CAShapeLayer.class]
        && [layer.sublayers[1] isKindOfClass:CAShapeLayer.class]) {
        track = (CAShapeLayer *)layer.sublayers[0];
        arc = (CAShapeLayer *)layer.sublayers[1];
    } else {
        CGMutablePathRef circle = CGPathCreateMutable();
        CGPathAddArc(circle, NULL, 12.0, 12.0, 9.5, (CGFloat)M_PI_2, (CGFloat)(M_PI_2 - M_PI * 2.0), true);
        track = [CAShapeLayer layer];
        track.frame = layer.bounds;
        track.path = circle;
        track.fillColor = [NSColor clearColor].CGColor;
        track.lineWidth = 2.4;
        track.lineCap = kCALineCapRound;
        [layer addSublayer:track];

        arc = [CAShapeLayer layer];
        arc.frame = layer.bounds;
        arc.path = circle;
        arc.fillColor = [NSColor clearColor].CGColor;
        arc.lineWidth = 2.4;
        arc.lineCap = kCALineCapRound;
        [layer addSublayer:arc];
        CGPathRelease(circle);
    }
    CGFloat clamped = fmin(1.0, fmax(0.0, progress));
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    track.strokeColor = (dark
        ? [NSColor colorWithWhite:1.0 alpha:0.18]
        : [NSColor colorWithWhite:0.0 alpha:0.12]).CGColor;
    arc.strokeColor = (dark
        ? [NSColor colorWithRed:0.32 green:0.72 blue:1.0 alpha:1.0]
        : [NSColor colorWithRed:0.10 green:0.48 blue:0.96 alpha:1.0]).CGColor;
    arc.strokeStart = 0.0;
    arc.strokeEnd = clamped;
    [CATransaction commit];
}

@implementation KlausOverlayManager

+ (instancetype)shared {
    static KlausOverlayManager *inst = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        inst = [[KlausOverlayManager alloc] init];
    });
    return inst;
}

- (instancetype)init {
    self = [super init];
    if (!self) return nil;
    self.themePref = @"system";
    self.islandForm = @"collapsed";
    self.islandPhase = @"idle";
    self.islandLang = @"en";
    self.islandBlurEngine = @"CABackdropLayer";
    self.islandPlaceholder = @"Speak or type...";
    self.islandDraftText = [NSMutableString string];
    self.islandReplyText = @"";
    self.guidePlatterViews = [NSMutableArray array];
    [[NSWorkspace sharedWorkspace].notificationCenter addObserver:self
                                                         selector:@selector(onWorkspaceAppActivated:)
                                                             name:NSWorkspaceDidActivateApplicationNotification
                                                           object:nil];
    return self;
}

- (BOOL)needsAnimationTick {
    if (self.pointerActive && self.pointerView.animating) return YES;
    if (self.islandActive && self.islandHaloView && self.islandHaloView.submitPulse > 0.0f && self.islandHaloView.submitPulse < 1.0f && !self.reducedMotion) return YES;
    if (self.islandActive && self.islandAnimating && !self.reducedMotion) return YES;
    if (self.receiptActive && self.islandHaloView.receiptMode && fabsf(self.islandHaloView.targetFoldProgress - self.islandHaloView.foldProgress) > 0.005f) return YES;
    if (self.confirmActive && self.confirmDeadline > 0) return YES;
    return NO;
}

- (void)updateDisplayLinkState {
    BOOL needed = [self needsAnimationTick];
    if (needed && !self.displayLinkRunning) {
        self.lastTickTime = CFAbsoluteTimeGetCurrent();
        self.fpsWindowStart = self.lastTickTime;
        self.fpsWindowFrames = 0;
        if (!_frameTimer) {
            dispatch_source_t timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
            // 120 Hz demand-driven pacing (~8.33 ms); cancelled immediately when idle (0% CPU).
            dispatch_source_set_timer(timer, DISPATCH_TIME_NOW, 8333333ULL, 500000ULL);
            __weak KlausOverlayManager *weakSelf = self;
            dispatch_source_set_event_handler(timer, ^{
                @autoreleasepool {
                    [weakSelf tickOnMainThread];
                }
            });
            _frameTimer = timer;
            dispatch_resume(_frameTimer);
        }
        self.displayLinkRunning = YES;
    } else if (!needed && self.displayLinkRunning) {
        if (_frameTimer) {
            dispatch_source_cancel(_frameTimer);
            _frameTimer = nil;
        }
        self.displayLinkRunning = NO;
    }
}

- (void)tickOnMainThread {
    if (!self.displayLinkRunning) return;
    CFTimeInterval now = CFAbsoluteTimeGetCurrent();
    float dt = (float)fmin(0.05, fmax(0.001, now - self.lastTickTime));
    self.lastTickTime = now;
    BOOL renderedAny = NO;

    if (self.pointerActive && self.pointerView) {
        [self.pointerView stepSimulationWithDt:dt];
        CGFloat panelSize = 180.0;
        NSRect pRect = ScreenRectFromTopLeft(
            NSMakeRect(self.pointerView.currentPos.x - panelSize * 0.5,
                       self.pointerView.currentPos.y - panelSize * 0.5,
                       panelSize, panelSize),
            nil);
        [self.pointerPanel setFrameOrigin:pRect.origin];
        [self.pointerView drawNow];
        renderedAny = YES;
    }
    if (self.islandActive && self.islandHaloView
        && (self.islandAnimating || (self.islandHaloView.submitPulse > 0.0f && self.islandHaloView.submitPulse < 1.0f))) {
        self.islandHaloView.timeSec += dt;
        if (self.islandHaloView.submitPulse > 0.0f && self.islandHaloView.submitPulse < 1.0f) {
            self.islandHaloView.submitPulse = fminf(1.0f, self.islandHaloView.submitPulse + dt * 2.2f);
            if (self.islandHaloView.submitPulse >= 1.0f) {
                self.islandHaloView.submitPulse = 0.0f;
            }
        }
        [self.islandHaloView drawNow];
        renderedAny = YES;
    }
    if (self.receiptActive && self.islandHaloView && self.islandHaloView.receiptMode) {
        float diff = self.islandHaloView.targetFoldProgress - self.islandHaloView.foldProgress;
        if (fabsf(diff) > 0.005f) {
            self.islandHaloView.foldProgress += diff * fminf(1.0f, dt * 11.0f);
            self.islandHaloView.timeSec += dt;
            [self.islandHaloView drawNow];
            renderedAny = YES;
        }
    }
    if (self.confirmActive && self.confirmDeadline > 0) {
        double rem = fmax(0.0, self.confirmDeadline - now);
        self.confirmTimerLayer.string = [NSString stringWithFormat:@"%.1fs · Tab", rem];
        if (self.confirmRingLayer && self.confirmDurationSec > 0.0) {
            KlausUpdateConfirmRingLayer(self.confirmRingLayer, (CGFloat)fmin(1.0, fmax(0.0, rem / self.confirmDurationSec)), self.confirmDarkTheme);
        }
        if (rem <= 0.0) {
            NSString *rid = self.confirmRequestId ?: @"";
            [self hideConfirmPill];
            EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"confirmPill", @"action": @"allow", @"requestId": rid, @"method": @"timeout"});
        }
        renderedAny = YES;
    }

    if (renderedAny) {
        self.totalRenderedFrames += 1;
        self.fpsWindowFrames += 1;
        double elapsed = now - self.fpsWindowStart;
        if (elapsed >= 0.25) {
            self.measuredFps = (double)self.fpsWindowFrames / elapsed;
            self.fpsWindowStart = now;
            self.fpsWindowFrames = 0;
        }
    }
    [self updateDisplayLinkState];
}

// --- Surface 1: Companion Island ---

- (void)onIslandMicClicked:(id)sender {
    (void)sender;
    EmitOverlayEvent(@{
        @"event": @"overlayAction",
        @"surface": @"companionIsland",
        @"action": @"toggleMute",
        @"muted": self.islandMuted ? @YES : @NO,
        @"voiceActive": self.islandVoiceActive ? @YES : @NO,
    });
}

- (void)onIslandPauseClicked:(id)sender {
    (void)sender;
    NSString *action = [self.islandPhase isEqualToString:@"paused"] ? @"resume" : @"pause";
    EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"companionIsland", @"action": action});
}

- (void)onIslandStopClicked:(id)sender {
    (void)sender;
    NSString *action = (self.islandVoiceActive && !self.islandCanPause) ? @"hangup" : @"stop";
    EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"companionIsland", @"action": action});
}

- (void)onIslandExpandClicked:(id)sender {
    (void)sender;
    NSString *nextForm = [self.islandForm isEqualToString:@"expanded"] ? @"collapsed" : @"expanded";
    EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"companionIsland", @"action": @"setForm", @"form": nextForm});
}

- (void)onIslandCloseClicked:(id)sender {
    (void)sender;
    EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"companionIsland", @"action": @"close"});
}

- (void)onIslandSendClicked:(id)sender {
    (void)sender;
    if (self.islandTextField) {
        [self.islandDraftText setString:(self.islandTextField.stringValue ?: @"")];
    }
    NSString *trimmed = [self.islandDraftText stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (!trimmed.length) return;
    [self.islandDraftText setString:@""];
    [self refreshIslandDraftDisplay];
    [self resignIslandTextFieldRestoreFocus:YES];
    if (!self.reducedMotion && self.islandHaloView) {
        self.islandHaloView.submitPulse = 0.04f;
        [self.islandHaloView drawNow];
        [self updateDisplayLinkState];
    }
    EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"companionIsland", @"action": @"submit", @"text": trimmed});
}

- (void)onIslandUndoClicked:(id)sender {
    (void)sender;
    EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"companionIsland", @"action": @"undo"});
}

- (void)onIslandDismissReplyClicked:(id)sender {
    (void)sender;
    self.islandReplyText = @"";
    EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"companionIsland", @"action": @"dismissReply"});
}

- (void)ensureIslandTextField {
    if (self.islandTextField || !self.islandComposerBox) return;
    CGFloat compW = self.islandComposerBox.bounds.size.width;
    KlausImeInputView *tf = [[KlausImeInputView alloc] initWithFrame:NSMakeRect(12.0, 7.0, MAX(80.0, compW - 52.0), 22.0)];
    __weak KlausOverlayManager *weakSelf = self;
    tf.onRequestFocus = ^{
        [weakSelf focusIslandTextField];
    };
    tf.onTextChanged = ^(NSString *text) {
        [weakSelf.islandDraftText setString:(text ?: @"")];
    };
    tf.onSubmit = ^{
        [weakSelf onIslandSendClicked:weakSelf.islandSendBtn];
    };
    tf.onEscape = ^{
        [weakSelf resignIslandTextFieldRestoreFocus:YES];
        CFTimeInterval now = CFAbsoluteTimeGetCurrent();
        BOOL doubleEsc = (weakSelf.islandLastEscAt > 0.0 && (now - weakSelf.islandLastEscAt) <= 0.45);
        weakSelf.islandLastEscAt = now;
        EmitOverlayEvent(@{
            @"event": @"overlayAction",
            @"surface": @"companionIsland",
            @"action": doubleEsc ? @"doubleEscape" : @"escape",
        });
    };
    [self.islandComposerBox addSubview:tf];
    self.islandTextField = tf;
}

- (void)focusIslandTextField {
    if (!self.islandActive || ![self.islandForm isEqualToString:@"expanded"] || !self.islandPanel) return;
    [self ensureIslandTextField];
    if (!self.islandTextField) return;
    if (!self.islandInputFocused) {
        NSRunningApplication *front = NSWorkspace.sharedWorkspace.frontmostApplication;
        if (front && front.processIdentifier != getpid()) {
            self.previousFocusedApp = front;
        }
    }
    if ([self.islandPanel isKindOfClass:KlausCompanionPanel.class]) {
        ((KlausCompanionPanel *)self.islandPanel).allowsKeyInput = YES;
    }
    self.islandInputFocused = YES;
    atomic_store(&gIslandInputFocusedAtomic, YES);
    self.islandTextField.inputFocused = YES;
    [self.islandPanel makeKeyAndOrderFront:nil];
    [self.islandPanel makeFirstResponder:self.islandTextField];
    [self.islandTextField refreshAppearance];
}

- (void)resignIslandTextFieldRestoreFocus:(BOOL)restore {
    BOOL wasFocused = self.islandInputFocused;
    NSRunningApplication *prevApp = self.previousFocusedApp;
    self.islandInputFocused = NO;
    atomic_store(&gIslandInputFocusedAtomic, NO);
    self.previousFocusedApp = nil;
    if (self.islandTextField) {
        [self.islandTextField unmarkText];
        self.islandTextField.inputFocused = NO;
        [self.islandTextField refreshAppearance];
    }
    if (self.islandPanel) {
        if (self.islandPanel.firstResponder != nil) {
            [self.islandPanel makeFirstResponder:nil];
        }
        if ([self.islandPanel isKindOfClass:KlausCompanionPanel.class]) {
            ((KlausCompanionPanel *)self.islandPanel).allowsKeyInput = NO;
        }
    }
    if (restore && wasFocused && prevApp && !prevApp.terminated && prevApp.processIdentifier != getpid()) {
        [prevApp activateWithOptions:0];
    }
}

- (void)onWorkspaceAppActivated:(NSNotification *)note {
    NSRunningApplication *activated = note.userInfo[NSWorkspaceApplicationKey];
    if (activated && activated.processIdentifier == getpid()) return;
    if (self.islandInputFocused) {
        [self resignIslandTextFieldRestoreFocus:NO];
    }
}

- (void)windowDidResignKey:(NSNotification *)note {
    if (note.object == self.islandPanel && self.islandInputFocused) {
        [self resignIslandTextFieldRestoreFocus:NO];
    }
}

- (void)refreshIslandDraftDisplay {
    if (!self.islandTextField) return;
    self.islandTextField.darkTheme = self.islandDarkTheme;
    self.islandTextField.placeholderString = self.islandPlaceholder ?: @"Speak or type...";
    NSString *draft = [self.islandDraftText copy];
    if (![self.islandTextField.stringValue isEqualToString:draft]) {
        [self.islandTextField setStringValue:draft];
    } else {
        [self.islandTextField refreshAppearance];
    }
}

- (void)applyIslandDragSnapForVisibleRect:(NSRect)visRect screen:(NSScreen * _Nullable)scr {
    NSScreen *target = scr ?: PrimaryGlobalScreen();
    if (!target || !self.islandPanel) return;
    NSRect wa = target.visibleFrame;
    CGFloat w = visRect.size.width;
    CGFloat h = visRect.size.height;
    CGFloat slackX = fmax(1.0, NSWidth(wa) - w);
    CGFloat slackY = fmax(1.0, NSHeight(wa) - h);
    CGFloat xRatio = fmin(1.0, fmax(0.0, (visRect.origin.x - NSMinX(wa)) / slackX));
    CGFloat topDist = fmax(0.0, (NSMaxY(wa) - h) - visRect.origin.y);
    CGFloat yRatio = fmin(1.0, fmax(0.0, topDist / slackY));
    NSString *anchor = nil;
    NSPoint snappedOrigin = NSMakePoint(visRect.origin.x - kKlausIslandShadowPad, visRect.origin.y - kKlausIslandShadowPad);

    if (topDist <= 140.0) {
        yRatio = 0.0;
        if (xRatio < 0.28) {
            anchor = @"left";
            snappedOrigin.x = NSMinX(wa) + 16.0 - kKlausIslandShadowPad;
        } else if (xRatio > 0.72) {
            anchor = @"right";
            snappedOrigin.x = NSMaxX(wa) - w - 16.0 - kKlausIslandShadowPad;
        } else {
            anchor = @"center";
            snappedOrigin.x = NSMinX(wa) + (NSWidth(wa) - w) * 0.5 - kKlausIslandShadowPad;
        }
        snappedOrigin.y = NSMaxY(wa) - h - 12.0 - kKlausIslandShadowPad;
        NSRect snappedWinFrame = NSMakeRect(round(snappedOrigin.x), round(snappedOrigin.y), self.islandPanel.frame.size.width, self.islandPanel.frame.size.height);
        if (!self.reducedMotion) {
            [NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
                ctx.duration = 0.18;
                ctx.timingFunction = [CAMediaTimingFunction functionWithControlPoints:0.22f :1.0f :0.36f :1.0f];
                [[self.islandPanel animator] setFrame:snappedWinFrame display:NO];
            } completionHandler:nil];
        } else {
            [self.islandPanel setFrame:snappedWinFrame display:NO];
        }
    }

    NSMutableDictionary *ev = [@{
        @"event": @"overlayAction",
        @"surface": @"companionIsland",
        @"action": @"moved",
        @"xRatio": @(xRatio),
        @"yRatio": @(yRatio),
    } mutableCopy];
    if (anchor) ev[@"anchor"] = anchor;
    EmitOverlayEvent(ev);
}

- (NSDictionary * _Nullable)islandVisibleBoundsTopLeft {
    if (!self.islandPanel) return nil;
    NSScreen *primary = PrimaryGlobalScreen();
    CGFloat primaryMaxY = primary ? NSMaxY(primary.frame) : 900.0;
    NSRect vis = NSInsetRect(self.islandPanel.frame, kKlausIslandShadowPad, kKlausIslandShadowPad);
    return @{
        @"x": @(round(vis.origin.x)),
        @"y": @(round(primaryMaxY - NSMaxY(vis))),
        @"width": @(round(vis.size.width)),
        @"height": @(round(vis.size.height)),
    };
}

- (void)ensureIslandPanelWithCaptureVisible:(BOOL)captureVisible {
    if (!self.islandPanel) {
        CGFloat pad = kKlausIslandShadowPad;
        CGFloat initW = 456.0, initH = 48.0;
        KlausCompanionPanel *p = [[KlausCompanionPanel alloc] initWithContentRect:NSMakeRect(0, 0, initW + pad * 2.0, initH + pad * 2.0)
            styleMask:(NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel)
            backing:NSBackingStoreBuffered defer:NO];
        ConfigureNonActivatingPanel(p, NO, captureVisible);
        p.hasShadow = NO;

        KlausIslandRootView *root = [[KlausIslandRootView alloc] initWithFrame:p.contentView.bounds];
        root.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        root.wantsLayer = YES;
        root.layerContentsRedrawPolicy = NSViewLayerContentsRedrawNever;
        root.layer.backgroundColor = [NSColor clearColor].CGColor;
        root.layer.masksToBounds = NO;
        __weak KlausOverlayManager *weakSelf = self;
        root.onDragFinished = ^(NSRect visRect, NSScreen * _Nullable scr) {
            [weakSelf applyIslandDragSnapForVisibleRect:visRect screen:scr];
        };
        p.contentView = root;

        CGRect innerRect = CGRectMake(pad, pad, initW, initH);
        CALayer *shadowLayer = [CALayer layer];
        shadowLayer.frame = innerRect;
        shadowLayer.backgroundColor = [NSColor clearColor].CGColor;
        shadowLayer.masksToBounds = NO;
        [root.layer addSublayer:shadowLayer];

        CALayer *clipLayer = [CALayer layer];
        clipLayer.frame = innerRect;
        clipLayer.cornerRadius = 24.0;
        clipLayer.cornerCurve = kCACornerCurveContinuous;
        clipLayer.masksToBounds = YES;
        [root.layer addSublayer:clipLayer];

        CALayer *backdropLayer = KlausCreateBackdropLayer(CGRectMake(0, 0, initW, initH), 24.0);
        if (backdropLayer) {
            backdropLayer.hidden = YES;
            [clipLayer addSublayer:backdropLayer];
        }

        CALayer *tintLayer = [CALayer layer];
        tintLayer.frame = CGRectMake(0, 0, initW, initH);
        tintLayer.cornerRadius = 24.0;
        tintLayer.cornerCurve = kCACornerCurveContinuous;
        tintLayer.borderWidth = 0.0;
        [clipLayer addSublayer:tintLayer];

        // Single shared CAMetalLayer for both the Companion Island (haloPipeline) and
        // the mutually exclusive 3D Receipt Card (receiptCardPipeline).
        // Start at the compact header orb+waveform strip size (116x48) so we never allocate
        // a full-width swapchain buffer before the first island layout.
        KlausHaloView *halo = [[KlausHaloView alloc] initWithFrame:NSMakeRect(pad, pad, 116.0, 48.0)];
        halo.maxRenderScale = 1.0;
        halo.clickTarget = self;
        halo.clickAction = @selector(onReceiptClicked:);
        [root addSubview:halo];

        NSView *box = [[NSView alloc] initWithFrame:NSMakeRect(pad, pad, initW, initH)];
        box.wantsLayer = YES;
        box.layerContentsRedrawPolicy = NSViewLayerContentsRedrawNever;
        box.layer.backgroundColor = [NSColor clearColor].CGColor;
        [root addSubview:box];

        // Specular rim layer hosted on box.layer (ABOVE all glass tiers and below content controls)
        // so NSGlassEffectView / NSVisualEffectView never obscure the 1pt continuous rounded border.
        CALayer *borderLayer = [CALayer layer];
        borderLayer.frame = CGRectMake(0, 0, initW, initH);
        borderLayer.cornerRadius = 24.0;
        borderLayer.cornerCurve = kCACornerCurveContinuous;
        borderLayer.borderWidth = 1.0;
        borderLayer.backgroundColor = [NSColor clearColor].CGColor;
        [box.layer addSublayer:borderLayer];

        KlausTextView *lbl = [KlausTextView labelWithString:@"Screen Companion"];
        lbl.font = KlausTitleFont();
        lbl.frame = NSMakeRect(116, 14, 176, 20);
        [box addSubview:lbl];

        KlausIconButton *micBtn = [[KlausIconButton alloc] initWithIcon:KlausIconMic target:self action:@selector(onIslandMicClicked:)];
        KlausIconButton *pauseBtn = [[KlausIconButton alloc] initWithIcon:KlausIconPause target:self action:@selector(onIslandPauseClicked:)];
        KlausIconButton *stopBtn = [[KlausIconButton alloc] initWithIcon:KlausIconStop target:self action:@selector(onIslandStopClicked:)];
        stopBtn.danger = YES;
        KlausIconButton *expandBtn = [[KlausIconButton alloc] initWithIcon:KlausIconChevronDown target:self action:@selector(onIslandExpandClicked:)];
        KlausIconButton *closeBtn = [[KlausIconButton alloc] initWithIcon:KlausIconClose target:self action:@selector(onIslandCloseClicked:)];
        [box addSubview:micBtn];
        [box addSubview:pauseBtn];
        [box addSubview:stopBtn];
        [box addSubview:expandBtn];
        [box addSubview:closeBtn];

        // Expanded inline composer well hosting a lazily allocated real NSTextField for full CJK/IME support.
        NSView *composerBox = [[NSView alloc] initWithFrame:NSMakeRect(14, 10, initW - 28, 36)];
        composerBox.wantsLayer = YES;
        composerBox.layerContentsRedrawPolicy = NSViewLayerContentsRedrawNever;
        composerBox.layer.cornerRadius = 12.0;
        composerBox.layer.cornerCurve = kCACornerCurveContinuous;
        composerBox.layer.borderWidth = 1.0;
        composerBox.hidden = YES;
        [box addSubview:composerBox];

        KlausIconButton *sendBtn = [[KlausIconButton alloc] initWithIcon:KlausIconSend target:self action:@selector(onIslandSendClicked:)];
        sendBtn.accent = YES;
        sendBtn.frame = NSMakeRect(initW - 60, 4, 28, 28);
        [composerBox addSubview:sendBtn];

        // Expanded reply / receipt section (14pt comfortable typography, high contrast >= 7:1).
        NSView *replyBox = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, initW, 76)];
        replyBox.wantsLayer = YES;
        replyBox.layerContentsRedrawPolicy = NSViewLayerContentsRedrawNever;
        replyBox.layer.backgroundColor = [NSColor clearColor].CGColor;
        replyBox.hidden = YES;
        [box addSubview:replyBox];

        CALayer *replyDiv = [CALayer layer];
        replyDiv.frame = CGRectMake(16, 75, initW - 32, 0.75);
        [replyBox.layer addSublayer:replyDiv];

        CATextLayer *replyLbl = KlausMakeTextLayer(CGRectMake(16, 12, initW - 68, 52), 14.0, NO, YES);
        [replyBox.layer addSublayer:replyLbl];

        KlausIconButton *undoBtn = [[KlausIconButton alloc] initWithIcon:KlausIconUndo target:self action:@selector(onIslandUndoClicked:)];
        undoBtn.hidden = YES;
        [replyBox addSubview:undoBtn];

        KlausIconButton *dismissReplyBtn = [[KlausIconButton alloc] initWithIcon:KlausIconClose target:self action:@selector(onIslandDismissReplyClicked:)];
        [replyBox addSubview:dismissReplyBtn];

        p.delegate = self;
        self.islandPanel = p;
        self.islandRootView = root;
        self.islandShadowLayer = shadowLayer;
        self.islandClipLayer = clipLayer;
        self.islandBackdropLayer = backdropLayer;
        self.islandTintLayer = tintLayer;
        self.islandBorderLayer = borderLayer;
        self.islandContainer = box;
        self.islandHaloView = halo;
        self.islandLabel = lbl;
        self.islandMicBtn = micBtn;
        self.islandPauseBtn = pauseBtn;
        self.islandStopBtn = stopBtn;
        self.islandExpandBtn = expandBtn;
        self.islandCloseBtn = closeBtn;
        self.islandComposerBox = composerBox;
        self.islandSendBtn = sendBtn;
        self.islandReplyBox = replyBox;
        self.islandReplyDivider = replyDiv;
        self.islandReplyTextLayer = replyLbl;
        self.islandUndoBtn = undoBtn;
        self.islandDismissReplyBtn = dismissReplyBtn;
    } else {
        self.islandPanel.sharingType = captureVisible ? NSWindowSharingReadOnly : NSWindowSharingNone;
    }
}

- (NSDictionary *)handleCompanionIsland:(NSDictionary *)args {
    // Deterministic test hooks for button actions and drag-snap without stealing focus.
    if ([args[@"testButtonAction"] isKindOfClass:NSString.class]) {
        NSString *act = args[@"testButtonAction"];
        if ([act isEqualToString:@"pause"] || [act isEqualToString:@"resume"]) [self onIslandPauseClicked:self.islandPauseBtn];
        else if ([act isEqualToString:@"stop"] || [act isEqualToString:@"hangup"]) [self onIslandStopClicked:self.islandStopBtn];
        else if ([act isEqualToString:@"toggleMute"]) [self onIslandMicClicked:self.islandMicBtn];
        else if ([act isEqualToString:@"toggleExpand"]) [self onIslandExpandClicked:self.islandExpandBtn];
        else if ([act isEqualToString:@"close"]) [self onIslandCloseClicked:self.islandCloseBtn];
        else if ([act isEqualToString:@"send"]) [self onIslandSendClicked:self.islandSendBtn];
        else if ([act isEqualToString:@"undo"]) [self onIslandUndoClicked:self.islandUndoBtn];
        else if ([act isEqualToString:@"dismissReply"]) [self onIslandDismissReplyClicked:self.islandDismissReplyBtn];
        NSString *front = NSWorkspace.sharedWorkspace.frontmostApplication.bundleIdentifier ?: @"";
        return @{@"ok": @YES, @"triggered": act, @"frontmostBundleId": front};
    }
    if ([args[@"testVirtualKey"] isKindOfClass:NSDictionary.class]) {
        NSDictionary *vk = args[@"testVirtualKey"];
        int64_t kc = [vk[@"keyCode"] longLongValue];
        NSString *txt = [vk[@"text"] isKindOfClass:NSString.class] ? vk[@"text"] : @"";
        BOOL consumed = [self handleVirtualKeyCode:kc
                                              text:txt
                                               cmd:[vk[@"cmd"] boolValue]
                                             shift:[vk[@"shift"] boolValue]
                                               alt:[vk[@"alt"] boolValue]
                                              ctrl:[vk[@"ctrl"] boolValue]
                                          isRepeat:[vk[@"isRepeat"] boolValue]];
        NSString *front = NSWorkspace.sharedWorkspace.frontmostApplication.bundleIdentifier ?: @"";
        return @{@"ok": @YES, @"consumed": consumed ? @YES : @NO, @"draftText": [self.islandDraftText copy], @"frontmostBundleId": front};
    }
    if ([args[@"dodgePoint"] isKindOfClass:NSDictionary.class]) {
        NSDictionary *dp = args[@"dodgePoint"];
        double dx = [dp[@"x"] doubleValue];
        double dy = [dp[@"y"] doubleValue];
        [self dodgeTopLeftPoint:CGPointMake(dx, dy)];
        NSDictionary *bounds = [self islandVisibleBoundsTopLeft] ?: @{};
        return @{@"ok": @YES, @"dodged": @YES, @"bounds": bounds};
    }
    if ([args[@"testBeginPassthrough"] isKindOfClass:NSDictionary.class]) {
        NSDictionary *pt = args[@"testBeginPassthrough"];
        KlausPointerPassthroughState st = [self beginPointerPassthroughAtX:[pt[@"x"] doubleValue] y:[pt[@"y"] doubleValue]];
        return @{
            @"ok": @YES,
            @"active": st.active ? @YES : @NO,
            @"wasDimmed": st.wasDimmed ? @YES : @NO,
            @"ignoresMouseEvents": self.islandPanel.ignoresMouseEvents ? @YES : @NO,
            @"alphaValue": @(self.islandPanel.alphaValue),
            @"depth": @(self.pointerPassthroughDepth),
        };
    }
    if ([args[@"testEndPassthrough"] boolValue]) {
        KlausPointerPassthroughState st = { YES, YES, NO, 1.0, self.passthroughDimmed };
        [self endPointerPassthrough:st];
        return @{
            @"ok": @YES,
            @"ignoresMouseEvents": self.islandPanel.ignoresMouseEvents ? @YES : @NO,
            @"alphaValue": @(self.islandPanel.alphaValue),
            @"depth": @(self.pointerPassthroughDepth),
        };
    }
    if ([args[@"testFocusInput"] boolValue]) {
        [self focusIslandTextField];
        return @{
            @"ok": @YES,
            @"hasTextField": self.islandTextField ? @YES : @NO,
            @"isInputFocused": self.islandInputFocused ? @YES : @NO,
            @"canBecomeKeyWindow": self.islandPanel.canBecomeKeyWindow ? @YES : @NO,
            @"previousAppBundleId": self.previousFocusedApp.bundleIdentifier ?: @"",
        };
    }
    if ([args[@"testResignInput"] boolValue]) {
        BOOL restore = args[@"restoreFocus"] ? [args[@"restoreFocus"] boolValue] : YES;
        [self resignIslandTextFieldRestoreFocus:restore];
        return @{
            @"ok": @YES,
            @"isInputFocused": self.islandInputFocused ? @YES : @NO,
            @"canBecomeKeyWindow": self.islandPanel.canBecomeKeyWindow ? @YES : @NO,
        };
    }
    if ([args[@"testSimulateExternalAppActivated"] boolValue]) {
        if (self.islandInputFocused) {
            [self resignIslandTextFieldRestoreFocus:NO];
        }
        return @{
            @"ok": @YES,
            @"isInputFocused": self.islandInputFocused ? @YES : @NO,
            @"canBecomeKeyWindow": self.islandPanel.canBecomeKeyWindow ? @YES : @NO,
        };
    }
    if ([args[@"testImeProtocolProbe"] boolValue]) {
        [self focusIslandTextField];
        if (!self.islandTextField) return @{@"ok": @NO, @"error": @"islandTextField missing"};
        // 1. Seed prefix + marked preedit, inspect markedRange/selectedRange/attributedSubstringForProposedRange.
        [self.islandTextField setStringValue:@"你好"];
        [self.islandTextField setMarkedText:@"shijie"
                              selectedRange:NSMakeRange(2, 4)
                           replacementRange:NSMakeRange(NSNotFound, 0)];
        NSRange mr = [self.islandTextField markedRange];
        NSRange sr = [self.islandTextField selectedRange];
        NSRange actual = NSMakeRange(0, 0);
        NSAttributedString *sub = [self.islandTextField attributedSubstringForProposedRange:mr actualRange:&actual];
        NSString *markedSub = sub ? sub.string : @"";
        // 2. Call unmarkText -> MUST commit markedText into storage rather than dropping it.
        [self.islandTextField unmarkText];
        NSString *afterUnmark = [self.islandTextField stringValue];
        BOOL hasMarkedAfterUnmark = [self.islandTextField hasMarkedText];
        // 3. Cmd+A selectAllText -> real full selection range, then deleteBackward clears all.
        [self.islandTextField selectAllText];
        NSRange selAll = [self.islandTextField selectedRange];
        [self.islandTextField doCommandBySelector:@selector(deleteBackward:)];
        NSString *afterDeleteAll = [self.islandTextField stringValue];
        return @{
            @"ok": @YES,
            @"markedRangeLocation": @(mr.location),
            @"markedRangeLength": @(mr.length),
            @"selectedRangeLocation": @(sr.location),
            @"selectedRangeLength": @(sr.length),
            @"attributedMarkedSubstring": markedSub ?: @"",
            @"afterUnmark": afterUnmark ?: @"",
            @"hasMarkedAfterUnmark": hasMarkedAfterUnmark ? @YES : @NO,
            @"selectAllLocation": @(selAll.location),
            @"selectAllLength": @(selAll.length),
            @"afterDeleteAll": afterDeleteAll ?: @"",
        };
    }
    if ([args[@"testImeCommit"] isKindOfClass:NSString.class]) {
        NSString *committed = args[@"testImeCommit"];
        NSString *marked = [args[@"testImeMarked"] isKindOfClass:NSString.class] ? args[@"testImeMarked"] : nil;
        [self focusIslandTextField];
        BOOL hadMarkedBeforeCommit = NO;
        if (self.islandTextField) {
            // Exercise real AppKit NSTextInputClient protocol (marked Pinyin preedit -> committed CJK text).
            if (marked.length > 0) {
                [self.islandTextField setMarkedText:marked
                                      selectedRange:NSMakeRange(marked.length, 0)
                                   replacementRange:NSMakeRange(NSNotFound, 0)];
                hadMarkedBeforeCommit = [self.islandTextField hasMarkedText];
            }
            [self.islandTextField insertText:committed replacementRange:NSMakeRange(NSNotFound, 0)];
        }
        BOOL submit = [args[@"submit"] boolValue];
        if (submit) {
            [self.islandTextField doCommandBySelector:@selector(insertNewline:)];
        }
        return @{
            @"ok": @YES,
            @"hasTextField": self.islandTextField ? @YES : @NO,
            @"conformsToTextInputClient": (self.islandTextField && [self.islandTextField conformsToProtocol:@protocol(NSTextInputClient)]) ? @YES : @NO,
            @"hadMarkedBeforeCommit": hadMarkedBeforeCommit ? @YES : @NO,
            @"hasMarkedAfterCommit": (self.islandTextField && [self.islandTextField hasMarkedText]) ? @YES : @NO,
            @"isInputFocused": self.islandInputFocused ? @YES : @NO,
            @"canBecomeKeyWindow": self.islandPanel.canBecomeKeyWindow ? @YES : @NO,
            @"draftText": [self.islandDraftText copy],
        };
    }
    if ([args[@"testDragTo"] isKindOfClass:NSDictionary.class] && self.islandPanel && self.islandActive) {
        NSDictionary *dt = args[@"testDragTo"];
        double tx = [dt[@"x"] doubleValue];
        double ty = [dt[@"y"] doubleValue];
        NSRect visNow = NSInsetRect(self.islandPanel.frame, kKlausIslandShadowPad, kKlausIslandShadowPad);
        NSRect movedVis = ScreenRectFromTopLeft(NSMakeRect(tx, ty, visNow.size.width, visNow.size.height), nil);
        [self.islandPanel setFrameOrigin:NSMakePoint(movedVis.origin.x - kKlausIslandShadowPad, movedVis.origin.y - kKlausIslandShadowPad)];
        [self applyIslandDragSnapForVisibleRect:movedVis screen:PrimaryGlobalScreen()];
        NSDictionary *bounds = [self islandVisibleBoundsTopLeft] ?: @{};
        return @{@"ok": @YES, @"bounds": bounds};
    }

    BOOL visible = args[@"visible"] ? [args[@"visible"] boolValue] : YES;
    if (!visible) {
        [self resignIslandTextFieldRestoreFocus:YES];
        if (self.islandActive) {
            KlausHideOverlayPanel(self.islandPanel);
        }
        KlausSetBackdropActive(self.islandBackdropLayer, NO, 0.0);
        if (self.islandPublicGlassView) {
            self.islandPublicGlassView.hidden = YES;
            if ([self.islandPublicGlassView isKindOfClass:NSVisualEffectView.class]) {
                ((NSVisualEffectView *)self.islandPublicGlassView).maskImage = nil;
            }
        }
        [self.islandHaloView releaseDrawableBacking];
        self.islandContainer.hidden = YES;
        self.islandActive = NO;
        self.islandAnimating = NO;
        atomic_store(&gIslandVisibleAtomic, NO);
        [self updateDisplayLinkState];
        malloc_zone_pressure_relief(NULL, 0);
        return @{@"ok": @YES, @"visible": @NO, @"sharingNone": @YES};
    }
    NSString *theme = [args[@"theme"] isKindOfClass:NSString.class] ? args[@"theme"] : self.themePref;
    self.themePref = theme;
    BOOL dark = IsDarkThemeForPreference(theme);
    self.islandDarkTheme = dark;
    BOOL reduced = EffectiveReducedMotion(args[@"reducedMotion"]);
    self.reducedMotion = reduced;
    BOOL captureVisible = [args[@"captureVisible"] boolValue];

    if (self.receiptActive || self.receiptOverlayView) {
        self.receiptDismissGen += 1;
        self.receiptOverlayView.hidden = YES;
        self.receiptActive = NO;
    }
    [self ensureIslandPanelWithCaptureVisible:captureVisible];
    self.islandHaloView.receiptMode = NO;
    self.islandContainer.hidden = NO;

    NSString *form = [args[@"form"] isKindOfClass:NSString.class] ? args[@"form"] : @"collapsed";
    self.islandForm = form;
    NSString *phase = [args[@"phase"] isKindOfClass:NSString.class] ? args[@"phase"] : @"controlling";
    self.islandPhase = phase;
    NSString *labelText = [args[@"label"] isKindOfClass:NSString.class] ? args[@"label"] : @"Screen Companion";

    BOOL zh = NO;
    if ([args[@"language"] isKindOfClass:NSString.class]) {
        zh = [args[@"language"] isEqualToString:@"zh"];
    } else {
        for (NSUInteger i = 0; i < labelText.length; i++) {
            if ([labelText characterAtIndex:i] >= 0x4E00) { zh = YES; break; }
        }
    }
    self.islandLang = zh ? @"zh" : @"en";
    if ([args[@"placeholder"] isKindOfClass:NSString.class]) {
        self.islandPlaceholder = args[@"placeholder"];
    } else {
        self.islandPlaceholder = zh ? @"说话或打字..." : @"Speak or type...";
    }
    if ([args[@"draftText"] isKindOfClass:NSString.class]) {
        [self.islandDraftText setString:args[@"draftText"]];
    }
    if ([args[@"replyText"] isKindOfClass:NSString.class]) {
        self.islandReplyText = args[@"replyText"];
    } else if (args[@"replyText"] == [NSNull null]) {
        self.islandReplyText = @"";
    }
    self.islandVoiceActive = [args[@"voiceActive"] isKindOfClass:NSNumber.class]
        ? [args[@"voiceActive"] boolValue]
        : ([phase isEqualToString:@"listening"] || [phase isEqualToString:@"speaking"]);
    self.islandMuted = [args[@"muted"] isKindOfClass:NSNumber.class] ? [args[@"muted"] boolValue] : NO;
    self.islandCanPause = [args[@"canPause"] isKindOfClass:NSNumber.class]
        ? [args[@"canPause"] boolValue]
        : ([phase isEqualToString:@"controlling"] || [phase isEqualToString:@"paused"]);
    self.islandCanStop = [args[@"canStop"] isKindOfClass:NSNumber.class]
        ? [args[@"canStop"] boolValue]
        : (self.islandCanPause || self.islandVoiceActive || [phase isEqualToString:@"thinking"]);
    self.islandCanUndo = [args[@"canUndo"] isKindOfClass:NSNumber.class] ? [args[@"canUndo"] boolValue] : NO;

    BOOL isOrb = [form isEqualToString:@"orb"];
    BOOL isExpanded = [form isEqualToString:@"expanded"];
    BOOL hasReply = isExpanded && self.islandReplyText.length > 0;
    CGFloat replyH = 0.0;
    if (hasReply) {
        NSUInteger len = self.islandReplyText.length;
        NSUInteger estLines = MAX((NSUInteger)2, MIN((NSUInteger)5, (len + 26) / 27));
        replyH = 26.0 + (CGFloat)estLines * 20.5;
    }
    CGFloat headerH = isOrb ? 68.0 : (isExpanded ? 44.0 : 48.0);
    CGFloat composerH = isExpanded ? 52.0 : 0.0;
    CGFloat w = isOrb ? 68.0 : (isExpanded ? 500.0 : 456.0);
    CGFloat h = isOrb ? 68.0 : (headerH + composerH + replyH);
    CGFloat cornerR = isOrb ? 34.0 : (isExpanded ? 20.0 : 24.0);
    CGFloat pad = kKlausIslandShadowPad;
    CGFloat winW = w + pad * 2.0;
    CGFloat winH = h + pad * 2.0;

    NSScreen *scr = PrimaryGlobalScreen();
    NSRect wa = scr ? scr.visibleFrame : NSMakeRect(0, 0, 1440, 900);
    CGFloat x = NSMinX(wa) + (NSWidth(wa) - w) * 0.5;
    CGFloat y = NSMaxY(wa) - h - 12.0;
    if ([args[@"x"] isKindOfClass:NSNumber.class] && [args[@"y"] isKindOfClass:NSNumber.class]) {
        NSRect converted = ScreenRectFromTopLeft(NSMakeRect([args[@"x"] doubleValue], [args[@"y"] doubleValue], w, h), nil);
        x = converted.origin.x;
        y = converted.origin.y;
    } else if ([args[@"anchor"] isKindOfClass:NSString.class]) {
        NSString *anchor = args[@"anchor"];
        if ([anchor isEqualToString:@"left"]) x = NSMinX(wa) + 16.0;
        else if ([anchor isEqualToString:@"right"]) x = NSMaxX(wa) - w - 16.0;
        else x = NSMinX(wa) + (NSWidth(wa) - w) * 0.5;
        y = NSMaxY(wa) - h - 12.0;
    } else if ([args[@"xRatio"] isKindOfClass:NSNumber.class] && [args[@"yRatio"] isKindOfClass:NSNumber.class]) {
        double xr = fmin(1.0, fmax(0.0, [args[@"xRatio"] doubleValue]));
        double yr = fmin(1.0, fmax(0.0, [args[@"yRatio"] doubleValue]));
        x = NSMinX(wa) + (NSWidth(wa) - w) * xr;
        y = NSMaxY(wa) - h - (NSHeight(wa) - h) * yr;
    }
    x = fmin(NSMaxX(wa) - w - 8.0, fmax(NSMinX(wa) + 8.0, x));
    y = fmin(NSMaxY(wa) - h - 8.0, fmax(NSMinY(wa) + 8.0, y));

    BOOL wantAnimate = [args[@"animate"] isKindOfClass:NSNumber.class] ? [args[@"animate"] boolValue] : NO;
    NSRect targetWinRect = NSMakeRect(round(x - pad), round(y - pad), winW, winH);
    BOOL sizeChanged = !NSEqualSizes(self.islandPanel.frame.size, targetWinRect.size);
    if (wantAnimate && !reduced && self.islandActive && !NSEqualRects(self.islandPanel.frame, targetWinRect)) {
        [NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
            ctx.duration = 0.18;
            ctx.timingFunction = [CAMediaTimingFunction functionWithControlPoints:0.22f :1.0f :0.36f :1.0f];
            [[self.islandPanel animator] setFrame:targetWinRect display:NO];
        } completionHandler:nil];
    } else {
        if (!NSEqualRects(self.islandPanel.frame, targetWinRect)) {
            [self.islandPanel setFrame:targetWinRect display:NO];
        }
    }
    if (sizeChanged) {
        malloc_zone_pressure_relief(NULL, 0);
    }

    // Configure tiered frosted-glass stack:
    //   1. Lightweight WindowServer CABackdropLayer when dynamically available and not overridden.
    //   2. Public macOS 26+ NSGlassEffectView (NSClassFromString) when CABackdropLayer is unavailable
    //      or explicitly requested via forceGlassFallback="public"/"glassEffect".
    //   3. Public macOS 13-25 NSVisualEffectView (HUDWindow + continuous rounded maskImage) whenever
    //      NSGlassEffectView is absent or forceGlassFallback="visualEffect".
    // Never degrades to an opaque solid block on any supported macOS release.
    CGRect innerRect = CGRectMake(pad, pad, w, h);
    NSRect innerNsRect = NSMakeRect(pad, pad, w, h);
    NSString *forceGlass = [args[@"forceGlassFallback"] isKindOfClass:NSString.class] ? args[@"forceGlassFallback"] : nil;
    BOOL usePublicFallback = (forceGlass.length > 0 && ![forceGlass isEqualToString:@"backdrop"]);
    BOOL blurApplied = NO;
    NSString *blurEngine = @"NSVisualEffectView";

    if (!usePublicFallback && self.islandBackdropLayer && KlausSetBackdropActive(self.islandBackdropLayer, YES, 24.0)) {
        blurApplied = YES;
        blurEngine = @"CABackdropLayer";
        if (self.islandPublicGlassView) {
            if ([self.islandPublicGlassView isKindOfClass:NSVisualEffectView.class]) {
                ((NSVisualEffectView *)self.islandPublicGlassView).maskImage = nil;
            }
            [self.islandPublicGlassView removeFromSuperview];
            self.islandPublicGlassView = nil;
        }
    } else {
        KlausSetBackdropActive(self.islandBackdropLayer, NO, 0.0);
        Class glassCls = [forceGlass isEqualToString:@"visualEffect"] ? Nil : NSClassFromString(@"NSGlassEffectView");
        if (glassCls) {
            if (!self.islandPublicGlassView || ![self.islandPublicGlassView isKindOfClass:glassCls]) {
                [self.islandPublicGlassView removeFromSuperview];
                NSView *gv = [[glassCls alloc] initWithFrame:innerNsRect];
                gv.wantsLayer = YES;
                [self.islandRootView addSubview:gv positioned:NSWindowBelow relativeTo:self.islandHaloView];
                self.islandPublicGlassView = gv;
            }
            self.islandPublicGlassView.frame = innerNsRect;
            self.islandPublicGlassView.hidden = NO;
            self.islandPublicGlassView.appearance = [NSAppearance appearanceNamed:(dark ? NSAppearanceNameVibrantDark : NSAppearanceNameVibrantLight)];
            @try {
                if ([self.islandPublicGlassView respondsToSelector:@selector(setCornerRadius:)]) {
                    [self.islandPublicGlassView setValue:@(cornerR) forKey:@"cornerRadius"];
                }
                if ([self.islandPublicGlassView respondsToSelector:@selector(setTintColor:)]) {
                    NSColor *tc = dark
                        ? [NSColor colorWithRed:0.08 green:0.10 blue:0.14 alpha:0.62]
                        : [NSColor colorWithRed:0.97 green:0.98 blue:0.995 alpha:0.66];
                    [self.islandPublicGlassView setValue:tc forKey:@"tintColor"];
                }
            } @catch (NSException *ex) { (void)ex; }
            blurApplied = YES;
            blurEngine = @"NSGlassEffectView";
        } else {
            if (!self.islandPublicGlassView || ![self.islandPublicGlassView isKindOfClass:NSVisualEffectView.class]) {
                [self.islandPublicGlassView removeFromSuperview];
                NSVisualEffectView *vev = [[NSVisualEffectView alloc] initWithFrame:innerNsRect];
                vev.material = NSVisualEffectMaterialHUDWindow;
                vev.blendingMode = NSVisualEffectBlendingModeBehindWindow;
                vev.state = NSVisualEffectStateActive;
                vev.wantsLayer = YES;
                [self.islandRootView addSubview:vev positioned:NSWindowBelow relativeTo:self.islandHaloView];
                self.islandPublicGlassView = vev;
            }
            NSVisualEffectView *vev = (NSVisualEffectView *)self.islandPublicGlassView;
            vev.frame = innerNsRect;
            vev.hidden = NO;
            vev.material = NSVisualEffectMaterialHUDWindow;
            vev.blendingMode = NSVisualEffectBlendingModeBehindWindow;
            vev.state = NSVisualEffectStateActive;
            vev.appearance = [NSAppearance appearanceNamed:(dark ? NSAppearanceNameVibrantDark : NSAppearanceNameVibrantLight)];
            vev.maskImage = KlausRoundedMaskImage(NSMakeSize(w, h), cornerR);
            blurApplied = YES;
            blurEngine = @"NSVisualEffectView";
        }
    }
    self.islandGlassApplied = blurApplied;
    self.islandBlurEngine = blurEngine;
    BOOL usingBackdropLayer = [blurEngine isEqualToString:@"CABackdropLayer"];
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    self.islandShadowLayer.hidden = NO;
    self.islandShadowLayer.frame = innerRect;
    CGPathRef shadowPath = CGPathCreateWithRoundedRect(CGRectMake(0, 0, w, h), cornerR, cornerR, NULL);
    self.islandShadowLayer.shadowPath = shadowPath;
    CGPathRelease(shadowPath);
    self.islandShadowLayer.shadowColor = [NSColor blackColor].CGColor;
    self.islandShadowLayer.shadowOpacity = dark ? 0.44f : 0.18f;
    self.islandShadowLayer.shadowRadius = 11.0;
    self.islandShadowLayer.shadowOffset = CGSizeMake(0.0, -4.0);

    self.islandClipLayer.hidden = !usingBackdropLayer;
    self.islandClipLayer.frame = innerRect;
    self.islandClipLayer.cornerRadius = cornerR;
    self.islandClipLayer.cornerCurve = kCACornerCurveContinuous;
    if (self.islandBackdropLayer) {
        self.islandBackdropLayer.frame = CGRectMake(0, 0, w, h);
        self.islandBackdropLayer.cornerRadius = cornerR;
    }
    self.islandTintLayer.frame = CGRectMake(0, 0, w, h);
    self.islandTintLayer.cornerRadius = cornerR;
    self.islandTintLayer.cornerCurve = kCACornerCurveContinuous;
    self.islandTintLayer.borderWidth = 0.0;
    self.islandTintLayer.backgroundColor = usingBackdropLayer
        ? (dark
            ? [NSColor colorWithRed:0.08 green:0.10 blue:0.14 alpha:0.80]
            : [NSColor colorWithRed:0.97 green:0.98 blue:0.995 alpha:0.82]).CGColor
        : [NSColor clearColor].CGColor;
    if (self.islandBorderLayer) {
        self.islandBorderLayer.hidden = NO;
        self.islandBorderLayer.frame = CGRectMake(0, 0, w, h);
        self.islandBorderLayer.cornerRadius = cornerR;
        self.islandBorderLayer.cornerCurve = kCACornerCurveContinuous;
        self.islandBorderLayer.borderWidth = 1.0;
        self.islandBorderLayer.borderColor = (dark
            ? [NSColor colorWithWhite:1.0 alpha:0.18]
            : [NSColor colorWithWhite:1.0 alpha:0.82]).CGColor;
        if ([blurEngine isEqualToString:@"NSVisualEffectView"]) {
            self.islandBorderLayer.backgroundColor = (dark
                ? [NSColor colorWithRed:0.06 green:0.08 blue:0.12 alpha:0.20]
                : [NSColor colorWithRed:0.98 green:0.985 blue:1.0 alpha:0.30]).CGColor;
        } else {
            self.islandBorderLayer.backgroundColor = [NSColor clearColor].CGColor;
        }
    }
    [CATransaction commit];

    if (!NSEqualRects(self.islandContainer.frame, innerNsRect)) {
        self.islandContainer.frame = innerNsRect;
    }

    int phaseCode = 0;
    simd_float4 primary = simd_make_float4(0.14f, 0.55f, 0.98f, 1.0f);
    simd_float4 accent = simd_make_float4(0.36f, 0.80f, 1.0f, 1.0f);
    if ([phase isEqualToString:@"listening"]) { phaseCode = 1; primary = simd_make_float4(0.06f, 0.72f, 0.95f, 1.0f); }
    else if ([phase isEqualToString:@"speaking"]) { phaseCode = 1; primary = simd_make_float4(0.10f, 0.74f, 0.56f, 1.0f); accent = simd_make_float4(0.28f, 0.88f, 0.72f, 1.0f); }
    else if ([phase isEqualToString:@"thinking"]) { phaseCode = 2; primary = simd_make_float4(0.45f, 0.44f, 0.96f, 1.0f); }
    else if ([phase isEqualToString:@"controlling"]) { phaseCode = 3; primary = simd_make_float4(0.12f, 0.56f, 0.98f, 1.0f); }
    else if ([phase isEqualToString:@"paused"]) { phaseCode = 4; primary = simd_make_float4(0.95f, 0.62f, 0.08f, 1.0f); accent = simd_make_float4(0.98f, 0.78f, 0.24f, 1.0f); }

    // Anchor Metal halo/orb/waveform strictly to the compact header orb+waveform strip
    // (116x48 in glass mode, full orb in orb mode) so expanded panels keep a tiny Metal swapchain.
    CGFloat haloH = isOrb ? h : headerH;
    CGFloat haloW = (isOrb || !blurApplied) ? w : MIN(w, 116.0);
    self.islandHaloView.frame = NSMakeRect(pad, pad + (h - haloH), haloW, haloH);
    self.islandHaloView.cornerRadius = (float)(isOrb ? cornerR : MIN(cornerR, haloH * 0.5));
    self.islandHaloView.headerHeight = (float)haloH;
    self.islandHaloView.glassBackdrop = blurApplied;
    self.islandHaloView.darkTheme = dark;
    self.islandHaloView.reducedMotion = reduced;
    self.islandHaloView.phaseCode = phaseCode;
    self.islandHaloView.primaryColor = primary;
    self.islandHaloView.accentColor = accent;
    self.islandHaloView.audioLevel = [args[@"audioLevel"] isKindOfClass:NSNumber.class] ? [args[@"audioLevel"] floatValue] : 0.28f;
    if ([args[@"submitPulse"] isKindOfClass:NSNumber.class] && [args[@"submitPulse"] boolValue] && !reduced) {
        self.islandHaloView.submitPulse = 0.04f;
    }
    if ([args[@"bars"] isKindOfClass:NSArray.class]) {
        self.islandHaloView.bars = args[@"bars"];
    } else {
        self.islandHaloView.bars = @[@0.24, @0.42, @0.72, @0.55, @0.86, @0.64, @0.90, @0.58, @0.74, @0.45, @0.62, @0.30];
    }

    // Layout unified header row (AppKit y=0 is bottom; top header starts at y = h - headerH).
    BOOL showControls = !isOrb;
    CGFloat headerBottomY = h - headerH;
    CGFloat btnY = headerBottomY + (headerH - 28.0) * 0.5;
    CGFloat rightEdge = w - 10.0;

    self.islandCloseBtn.hidden = !showControls;
    self.islandExpandBtn.hidden = !showControls;
    self.islandStopBtn.hidden = !(showControls && self.islandCanStop);
    self.islandPauseBtn.hidden = !(showControls && self.islandCanPause);
    self.islandMicBtn.hidden = !showControls;

    if (showControls) {
        self.islandCloseBtn.frame = NSMakeRect(rightEdge - 28.0, btnY, 28.0, 28.0);
        self.islandCloseBtn.toolTip = zh ? @"关闭浮窗" : @"Close";
        [self.islandCloseBtn setAccessibilityLabel:self.islandCloseBtn.toolTip];
        [self.islandCloseBtn applyThemeDark:dark];
        rightEdge -= 32.0;

        self.islandExpandBtn.iconKind = isExpanded ? KlausIconChevronUp : KlausIconChevronDown;
        self.islandExpandBtn.frame = NSMakeRect(rightEdge - 28.0, btnY, 28.0, 28.0);
        self.islandExpandBtn.toolTip = isExpanded
            ? (zh ? @"收起为胶囊" : @"Collapse capsule")
            : (zh ? @"展开输入框" : @"Expand composer");
        [self.islandExpandBtn setAccessibilityLabel:self.islandExpandBtn.toolTip];
        [self.islandExpandBtn applyThemeDark:dark];
        rightEdge -= 32.0;

        if (!self.islandStopBtn.hidden) {
            self.islandStopBtn.iconKind = (self.islandVoiceActive && !self.islandCanPause) ? KlausIconHangup : KlausIconStop;
            self.islandStopBtn.frame = NSMakeRect(rightEdge - 28.0, btnY, 28.0, 28.0);
            self.islandStopBtn.toolTip = (self.islandVoiceActive && !self.islandCanPause)
                ? (zh ? @"挂断语音" : @"End voice call")
                : (zh ? @"停止操作" : @"Stop control");
            [self.islandStopBtn setAccessibilityLabel:self.islandStopBtn.toolTip];
            [self.islandStopBtn applyThemeDark:dark];
            rightEdge -= 32.0;
        }

        if (!self.islandPauseBtn.hidden) {
            BOOL isPaused = [phase isEqualToString:@"paused"];
            self.islandPauseBtn.iconKind = isPaused ? KlausIconPlay : KlausIconPause;
            self.islandPauseBtn.frame = NSMakeRect(rightEdge - 28.0, btnY, 28.0, 28.0);
            self.islandPauseBtn.toolTip = isPaused ? (zh ? @"继续操作" : @"Resume") : (zh ? @"暂停操作" : @"Pause");
            [self.islandPauseBtn setAccessibilityLabel:self.islandPauseBtn.toolTip];
            [self.islandPauseBtn applyThemeDark:dark];
            rightEdge -= 32.0;
        }

        self.islandMicBtn.iconKind = self.islandMuted ? KlausIconMicSlash : KlausIconMic;
        self.islandMicBtn.activeState = self.islandVoiceActive && !self.islandMuted;
        self.islandMicBtn.frame = NSMakeRect(rightEdge - 28.0, btnY, 28.0, 28.0);
        self.islandMicBtn.toolTip = self.islandMuted
            ? (zh ? @"取消静音" : @"Unmute microphone")
            : (self.islandVoiceActive ? (zh ? @"静音麦克风" : @"Mute microphone") : (zh ? @"切换语音" : @"Toggle voice"));
        [self.islandMicBtn setAccessibilityLabel:self.islandMicBtn.toolTip];
        [self.islandMicBtn applyThemeDark:dark];
        rightEdge -= 34.0;
    }

    self.islandLabel.hidden = !showControls;
    self.islandLabel.stringValue = labelText;
    self.islandLabel.textColor = dark ? [NSColor colorWithWhite:0.97 alpha:1.0] : [NSColor colorWithWhite:0.08 alpha:1.0];
    CGFloat lblX = 114.0;
    self.islandLabel.frame = NSMakeRect(lblX, headerBottomY + (headerH - 20.0) * 0.5, MAX(60.0, rightEdge - lblX), 20.0);

    // Layout expanded inline composer well with real NSTextField (lazy-allocated on expand).
    self.islandComposerBox.hidden = !isExpanded;
    if (isExpanded) {
        CGFloat compY = replyH + 10.0;
        CGFloat compW = w - 28.0;
        self.islandComposerBox.frame = NSMakeRect(14.0, compY, compW, 36.0);
        [self ensureIslandTextField];
        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        self.islandComposerBox.layer.backgroundColor = (dark
            ? [NSColor colorWithWhite:1.0 alpha:0.09]
            : [NSColor colorWithRed:0.08 green:0.12 blue:0.18 alpha:0.06]).CGColor;
        self.islandComposerBox.layer.borderColor = (dark
            ? [NSColor colorWithWhite:1.0 alpha:0.14]
            : [NSColor colorWithRed:0.08 green:0.12 blue:0.18 alpha:0.11]).CGColor;
        [CATransaction commit];
        self.islandTextField.frame = NSMakeRect(12.0, 6.0, MAX(80.0, compW - 52.0), 22.0);
        self.islandSendBtn.frame = NSMakeRect(compW - 32.0, 4.0, 28.0, 28.0);
        self.islandSendBtn.toolTip = zh ? @"发送指令" : @"Send";
        [self.islandSendBtn setAccessibilityLabel:self.islandSendBtn.toolTip];
        [self.islandSendBtn applyThemeDark:dark];
        [self refreshIslandDraftDisplay];
    } else if (self.islandInputFocused) {
        [self resignIslandTextFieldRestoreFocus:YES];
    }

    // Layout expanded reply / receipt section.
    self.islandReplyBox.hidden = !hasReply;
    if (hasReply) {
        self.islandReplyBox.frame = NSMakeRect(0.0, 0.0, w, replyH);
        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        self.islandReplyDivider.frame = CGRectMake(16.0, replyH - 1.0, w - 32.0, 0.75);
        self.islandReplyDivider.backgroundColor = (dark
            ? [NSColor colorWithWhite:1.0 alpha:0.12]
            : [NSColor colorWithWhite:0.0 alpha:0.09]).CGColor;
        CGFloat trailingW = self.islandCanUndo ? 72.0 : 42.0;
        self.islandReplyTextLayer.frame = CGRectMake(16.0, 10.0, MAX(120.0, w - 16.0 - trailingW), replyH - 22.0);
        self.islandReplyTextLayer.string = self.islandReplyText;
        self.islandReplyTextLayer.foregroundColor = (dark
            ? [NSColor colorWithWhite:0.96 alpha:1.0]
            : [NSColor colorWithWhite:0.08 alpha:1.0]).CGColor;
        [CATransaction commit];

        self.islandDismissReplyBtn.frame = NSMakeRect(w - 34.0, replyH - 34.0, 24.0, 24.0);
        self.islandDismissReplyBtn.toolTip = zh ? @"收起回复" : @"Dismiss reply";
        [self.islandDismissReplyBtn setAccessibilityLabel:self.islandDismissReplyBtn.toolTip];
        [self.islandDismissReplyBtn applyThemeDark:dark];

        self.islandUndoBtn.hidden = !self.islandCanUndo;
        if (self.islandCanUndo) {
            self.islandUndoBtn.frame = NSMakeRect(w - 64.0, replyH - 34.0, 26.0, 26.0);
            self.islandUndoBtn.toolTip = zh ? @"撤销上一步" : @"Undo last action";
            [self.islandUndoBtn setAccessibilityLabel:self.islandUndoBtn.toolTip];
            [self.islandUndoBtn applyThemeDark:dark];
        }
    }

    if (self.pointerPassthroughDepth > 0) {
        // Preserve active atomic pointer passthrough (ignoresMouseEvents=YES, alphaValue=0.15)
        // when a concurrent status refresh arrives mid-click or mid-drag (D2-FIX-05).
        self.passthroughSavedIgnoresMouse = NO;
        self.passthroughSavedAlpha = 1.0;
        [self.islandPanel orderFrontRegardless];
    } else {
        KlausShowOverlayPanel(self.islandPanel, NO);
    }
    self.islandActive = YES;
    atomic_store(&gIslandVisibleAtomic, YES);
    self.islandAnimating = [args[@"animate"] isKindOfClass:NSNumber.class] ? [args[@"animate"] boolValue] : NO;
    [self.islandHaloView drawNow];
    [self updateDisplayLinkState];

    if (isExpanded && [args[@"focusInput"] boolValue]) {
        [self focusIslandTextField];
    }
    if (!self.islandAnimating && !self.guideActive && !self.pointerActive) {
        [[KlausMetalRegistry shared] releaseIdlePipelines];
        malloc_zone_pressure_relief(NULL, 0);
    }

    NSString *frontBundle = NSWorkspace.sharedWorkspace.frontmostApplication.bundleIdentifier ?: @"";
    NSDictionary *boundsDict = [self islandVisibleBoundsTopLeft] ?: @{};
    return @{
        @"ok": @YES,
        @"visible": @YES,
        @"windowNumber": @(self.islandPanel.windowNumber),
        @"sharingNone": (self.islandPanel.sharingType == NSWindowSharingNone) ? @YES : @NO,
        @"nonActivating": ((self.islandPanel.styleMask & NSWindowStyleMaskNonactivatingPanel) != 0) ? @YES : @NO,
        @"canBecomeKeyWindow": self.islandPanel.canBecomeKeyWindow ? @YES : @NO,
        @"hasTextField": self.islandTextField ? @YES : @NO,
        @"isInputFocused": self.islandInputFocused ? @YES : @NO,
        @"ignoresMouseEvents": self.islandPanel.ignoresMouseEvents ? @YES : @NO,
        @"alphaValue": @(self.islandPanel.alphaValue),
        @"darkTheme": dark ? @YES : @NO,
        @"reducedMotion": reduced ? @YES : @NO,
        @"form": form,
        @"glassBackdropApplied": blurApplied ? @YES : @NO,
        @"backgroundBlurEngine": self.islandBlurEngine ?: @"CABackdropLayer",
        @"publicGlassFallbackAvailable": @YES,
        @"borderAboveGlass": @YES,
        @"clipLayerHiddenForPublicGlass": (!usingBackdropLayer && self.islandClipLayer.hidden) ? @YES : @NO,
        @"roundedShadow": @YES,
        @"windowShadow": self.islandPanel.hasShadow ? @YES : @NO,
        @"bounds": boundsDict,
        @"frontmostBundleId": frontBundle,
        @"draftText": [self.islandDraftText copy],
    };
}

// --- Surface 1B: 3D Receipt Card ---

- (void)onReceiptClicked:(id)sender {
    (void)sender;
    self.receiptDismissGen += 1;
    self.receiptOverlayView.hidden = YES;
    if (!self.islandActive) {
        KlausHideOverlayPanel(self.islandPanel);
    }
    self.receiptActive = NO;
    [self updateDisplayLinkState];
    EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"receiptCard", @"action": @"dismiss"});
}

- (NSDictionary *)handleReceiptCard:(NSDictionary *)args {
    BOOL visible = args[@"visible"] ? [args[@"visible"] boolValue] : YES;
    if (!visible) {
        self.receiptDismissGen += 1;
        self.receiptOverlayView.hidden = YES;
        if (!self.islandActive) {
            KlausHideOverlayPanel(self.islandPanel);
        }
        self.receiptActive = NO;
        [self updateDisplayLinkState];
        return @{@"ok": @YES, @"visible": @NO};
    }
    NSString *theme = [args[@"theme"] isKindOfClass:NSString.class] ? args[@"theme"] : self.themePref;
    BOOL dark = IsDarkThemeForPreference(theme);
    BOOL reduced = EffectiveReducedMotion(args[@"reducedMotion"]);
    BOOL captureVisible = [args[@"captureVisible"] boolValue];

    // Reuse the single top-bar NSPanel and its single CAMetalLayer between the mutually
    // exclusive Companion Island and 3D Receipt Card.
    [self ensureIslandPanelWithCaptureVisible:captureVisible];
    [self resignIslandTextFieldRestoreFocus:NO];
    KlausSetBackdropActive(self.islandBackdropLayer, NO, 0.0);
    if (self.islandPublicGlassView) {
        self.islandPublicGlassView.hidden = YES;
    }
    self.islandShadowLayer.hidden = YES;
    self.islandClipLayer.hidden = YES;
    self.islandContainer.hidden = YES;
    self.islandActive = NO;
    self.islandAnimating = NO;
    atomic_store(&gIslandVisibleAtomic, NO);

    if (!self.receiptOverlayView) {
        NSView *ro = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 380, 124)];
        ro.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        ro.wantsLayer = YES;
        ro.layer.backgroundColor = [NSColor clearColor].CGColor;
        [self.islandPanel.contentView addSubview:ro];

        KlausTextView *t = [KlausTextView labelWithString:@"Task Completed"];
        t.font = KlausTitleFont();
        t.frame = NSMakeRect(22, 82, 336, 20);
        [ro addSubview:t];

        KlausTextView *b = [KlausTextView labelWithString:@""];
        b.wrapped = YES;
        b.font = KlausBodyFont();
        b.frame = NSMakeRect(22, 22, 336, 54);
        [ro addSubview:b];

        self.receiptOverlayView = ro;
        self.receiptTitle = t;
        self.receiptBody = b;
    }
    self.receiptOverlayView.hidden = NO;
    self.islandPanel.contentView.layer.cornerRadius = 0.0;
    self.islandPanel.contentView.layer.masksToBounds = NO;

    NSScreen *scr = PrimaryGlobalScreen();
    NSRect wa = scr ? scr.visibleFrame : NSMakeRect(0, 0, 1440, 900);
    CGFloat w = 380.0, h = 124.0;
    CGFloat x = NSMinX(wa) + (NSWidth(wa) - w) * 0.5;
    CGFloat y = NSMaxY(wa) - h - 78.0;
    NSRect receiptTarget = NSMakeRect(x, y, w, h);
    if (!NSEqualRects(self.islandPanel.frame, receiptTarget)) {
        [self.islandPanel setFrame:receiptTarget display:NO];
    }
    NSRect rvBounds = NSMakeRect(0, 0, w, h);
    self.islandHaloView.frame = rvBounds;
    self.receiptOverlayView.frame = rvBounds;
    self.islandHaloView.receiptMode = YES;
    self.islandHaloView.glassBackdrop = NO;
    self.islandHaloView.darkTheme = dark;
    self.islandHaloView.reducedMotion = reduced;
    float fold = [args[@"foldProgress"] isKindOfClass:NSNumber.class] ? [args[@"foldProgress"] floatValue] : 1.0f;
    self.islandHaloView.targetFoldProgress = fold;
    self.islandHaloView.foldProgress = reduced ? fold : ([args[@"animate"] boolValue] ? 0.12f : fold);
    self.receiptTitle.stringValue = [args[@"title"] isKindOfClass:NSString.class] ? args[@"title"] : @"Completed · 4 steps (1.2s)";
    self.receiptBody.stringValue = [args[@"summary"] isKindOfClass:NSString.class] ? args[@"summary"] : @"Native 3D receipt card rendered via Metal.";
    self.receiptTitle.textColor = dark ? [NSColor colorWithWhite:0.96 alpha:1.0] : [NSColor colorWithWhite:0.12 alpha:1.0];
    self.receiptBody.textColor = dark ? [NSColor colorWithWhite:0.78 alpha:1.0] : [NSColor colorWithWhite:0.30 alpha:1.0];

    KlausShowOverlayPanel(self.islandPanel, NO);
    self.receiptActive = YES;
    [self.islandHaloView drawNow];
    [self updateDisplayLinkState];

    self.receiptDismissGen += 1;
    uint64_t dismissGen = self.receiptDismissGen;
    double autoDismissMs = 0.0;
    if ([args[@"autoDismissMs"] isKindOfClass:NSNumber.class]) {
        autoDismissMs = [args[@"autoDismissMs"] doubleValue];
    } else if ([args[@"animate"] boolValue]) {
        autoDismissMs = 5000.0;
    }
    if (autoDismissMs > 0.0) {
        __weak KlausOverlayManager *weakSelf = self;
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(autoDismissMs * (double)NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
            KlausOverlayManager *s = weakSelf;
            if (!s || !s.receiptActive || s.receiptDismissGen != dismissGen) return;
            s.receiptOverlayView.hidden = YES;
            if (!s.islandActive) {
                KlausHideOverlayPanel(s.islandPanel);
            }
            s.receiptActive = NO;
            [s updateDisplayLinkState];
            EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"receiptCard", @"action": @"autoDismiss"});
        });
    }

    return @{
        @"ok": @YES,
        @"visible": @YES,
        @"windowNumber": @(self.islandPanel.windowNumber),
        @"sharingNone": (self.islandPanel.sharingType == NSWindowSharingNone) ? @YES : @NO,
        @"autoDismissMs": @(autoDismissMs),
    };
}

// --- Surface 2: Pointer Overlay ---

- (NSDictionary *)handlePointer:(NSDictionary *)args {
    BOOL visible = args[@"visible"] ? [args[@"visible"] boolValue] : YES;
    if (!visible) {
        [self.pointerView releaseDrawableBacking];
        KlausHideOverlayPanel(self.pointerPanel);
        self.pointerActive = NO;
        self.pointerView.animating = NO;
        [self updateDisplayLinkState];
        return @{@"ok": @YES, @"visible": @NO};
    }
    NSString *theme = [args[@"theme"] isKindOfClass:NSString.class] ? args[@"theme"] : self.themePref;
    BOOL dark = IsDarkThemeForPreference(theme);
    BOOL reduced = EffectiveReducedMotion(args[@"reducedMotion"]);
    BOOL captureVisible = [args[@"captureVisible"] boolValue];

    NSScreen *primary = PrimaryGlobalScreen();
    NSRect fullFrame = primary ? primary.frame : NSMakeRect(0, 0, 1440, 900);
    float tx = [args[@"x"] isKindOfClass:NSNumber.class] ? [args[@"x"] floatValue] : (float)(fullFrame.size.width * 0.5);
    float ty = [args[@"y"] isKindOfClass:NSNumber.class] ? [args[@"y"] floatValue] : (float)(fullFrame.size.height * 0.5);
    float startX = [args[@"fromX"] isKindOfClass:NSNumber.class] ? [args[@"fromX"] floatValue]
        : (self.pointerActive && self.pointerView ? self.pointerView.currentPos.x : tx);
    float startY = [args[@"fromY"] isKindOfClass:NSNumber.class] ? [args[@"fromY"] floatValue]
        : (self.pointerActive && self.pointerView ? self.pointerView.currentPos.y : ty);

    NSString *speedName = [args[@"pointerSpeed"] isKindOfClass:NSString.class] ? args[@"pointerSpeed"] : @"balanced";
    float speed = 5200.0f;
    if ([speedName isEqualToString:@"fast"]) speed = 100000.0f;
    else if ([speedName isEqualToString:@"deliberate"] || [speedName isEqualToString:@"slow"]) speed = 2600.0f;

    NSString *style = [args[@"style"] isKindOfClass:NSString.class] ? args[@"style"] : @"companion";
    int styleCode = 0;
    if ([style isEqualToString:@"system"] || [style isEqualToString:@"ring"] || [style isEqualToString:@"pulse"]) styleCode = 1;
    else if ([style isEqualToString:@"black"] || [style isEqualToString:@"arrow"] || [style isEqualToString:@"classic"]) styleCode = 2;
    else if ([style isEqualToString:@"cua"] || [style isEqualToString:@"spark"] || [style isEqualToString:@"orb"]) styleCode = 3;
    else if ([style isEqualToString:@"clickEffects"] || [style isEqualToString:@"crosshair"] || [style isEqualToString:@"reticle"]) styleCode = 4;

    NSString *phase = [args[@"phase"] isKindOfClass:NSString.class] ? args[@"phase"] : @"moving";
    int phaseCode = 1;
    if ([phase isEqualToString:@"idle"]) phaseCode = 0;
    else if ([phase isEqualToString:@"clicking"]) phaseCode = 2;
    else if ([phase isEqualToString:@"dragging"]) phaseCode = 3;

    BOOL hasAnimateFlag = [args[@"animate"] isKindOfClass:NSNumber.class];
    BOOL allowAnimate = hasAnimateFlag ? [args[@"animate"] boolValue] : YES;
    float initialRipple = 0.0f;
    if ([args[@"rippleProgress"] isKindOfClass:NSNumber.class]) {
        initialRipple = [args[@"rippleProgress"] floatValue];
    } else if ([args[@"ripple"] boolValue] || phaseCode == 2) {
        initialRipple = allowAnimate ? 0.08f : 0.34f;
    }

    float dx = tx - startX;
    float dy = ty - startY;
    float dist = hypotf(dx, dy);
    BOOL shouldAnimate = allowAnimate && ((!reduced && speed < 50000.0f && dist > 0.75f) || (initialRipple > 0.0f && !reduced));
    float anchorX = shouldAnimate ? startX : tx;
    float anchorY = shouldAnimate ? startY : ty;

    CGFloat panelSize = 180.0;
    NSRect pFrame = ScreenRectFromTopLeft(NSMakeRect(anchorX - panelSize * 0.5, anchorY - panelSize * 0.5, panelSize, panelSize), nil);
    if (!self.pointerPanel) {
        NSPanel *p = [[NSPanel alloc] initWithContentRect:pFrame
            styleMask:(NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel)
            backing:NSBackingStoreBuffered defer:NO];
        ConfigureNonActivatingPanel(p, YES, captureVisible);
        KlausPointerView *pv = [[KlausPointerView alloc] initWithFrame:p.contentView.bounds];
        pv.maxRenderScale = 1.0;
        pv.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        p.contentView = pv;
        self.pointerPanel = p;
        self.pointerView = pv;
    } else {
        self.pointerPanel.sharingType = captureVisible ? NSWindowSharingReadOnly : NSWindowSharingNone;
        [self.pointerPanel setFrame:pFrame display:NO];
    }

    self.pointerView.darkTheme = dark;
    self.pointerView.reducedMotion = reduced;
    self.pointerView.styleCode = styleCode;
    self.pointerView.phaseCode = phaseCode;
    self.pointerView.speedPtsPerSec = speed;
    self.pointerView.currentPos = simd_make_float2(anchorX, anchorY);
    self.pointerView.targetPos = simd_make_float2(tx, ty);
    if ([args[@"velocityX"] isKindOfClass:NSNumber.class] && [args[@"velocityY"] isKindOfClass:NSNumber.class]) {
        self.pointerView.velocity = simd_make_float2([args[@"velocityX"] floatValue], [args[@"velocityY"] floatValue]);
    } else if (shouldAnimate && dist > 0.75f) {
        self.pointerView.velocity = simd_make_float2((dx / dist) * speed, (dy / dist) * speed);
    } else if (!allowAnimate && dist > 0.75f) {
        self.pointerView.velocity = simd_make_float2((dx / dist) * fminf(speed, 5200.0f), (dy / dist) * fminf(speed, 5200.0f));
    } else {
        self.pointerView.velocity = simd_make_float2(0.0f, 0.0f);
    }
    self.pointerView.rippleProgress = initialRipple;
    self.pointerView.animating = shouldAnimate;

    KlausShowOverlayPanel(self.pointerPanel, YES);
    self.pointerActive = YES;
    [self.pointerView drawNow];
    [self updateDisplayLinkState];

    return @{
        @"ok": @YES,
        @"visible": @YES,
        @"windowNumber": @(self.pointerPanel.windowNumber),
        @"sharingNone": (self.pointerPanel.sharingType == NSWindowSharingNone) ? @YES : @NO,
        @"ignoresMouseEvents": self.pointerPanel.ignoresMouseEvents ? @YES : @NO,
        @"animating": shouldAnimate ? @YES : @NO,
        @"style": style,
        @"styleCode": @(styleCode),
        @"pointerSpeed": speedName,
        @"rippleProgress": @(self.pointerView.rippleProgress),
    };
}

// --- Surface 3: Guide / Ink Annotation Overlay ---

- (NSDictionary *)handleGuide:(NSDictionary *)args {
    BOOL visible = args[@"visible"] ? [args[@"visible"] boolValue] : YES;
    if (!visible || [args[@"clear"] boolValue]) {
        for (NSView *v in self.guidePlatterViews) v.hidden = YES;
        [self.guideInkView.segmentsBuffer setLength:0];
        self.guideInkView.segmentCount = 0;
        [self.guideInkView releaseDrawableBacking];
        KlausHideOverlayPanel(self.guidePanel);
        self.guideActive = NO;
        [self updateDisplayLinkState];
        return @{@"ok": @YES, @"visible": @NO, @"segmentCount": @0, @"platterCount": @0};
    }

    NSString *theme = [args[@"theme"] isKindOfClass:NSString.class] ? args[@"theme"] : self.themePref;
    BOOL dark = IsDarkThemeForPreference(theme);
    BOOL reduced = EffectiveReducedMotion(args[@"reducedMotion"]);
    BOOL captureVisible = [args[@"captureVisible"] boolValue];

    NSArray *items = [args[@"items"] isKindOfClass:NSArray.class] ? args[@"items"] : @[];
    NSMutableData *rawSegData = [NSMutableData data];
    NSMutableArray<NSDictionary *> *platterSpecs = [NSMutableArray array];
    NSUInteger segCount = 0;

    __block double minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9;
    void (^includePt)(double, double) = ^(double px, double py) {
        if (px < minX) minX = px;
        if (py < minY) minY = py;
        if (px > maxX) maxX = px;
        if (py > maxY) maxY = py;
    };

    for (id raw in items) {
        if (![raw isKindOfClass:NSDictionary.class]) continue;
        NSDictionary *item = raw;
        NSString *kind = [item[@"kind"] isKindOfClass:NSString.class] ? item[@"kind"] : @"stroke";
        simd_float4 col = ParseHexColor(item[@"color"], simd_make_float4(0.14f, 0.56f, 0.98f, 1.0f));
        float width = [item[@"width"] isKindOfClass:NSNumber.class] ? [item[@"width"] floatValue] : 4.5f;
        float opacity = [item[@"opacity"] isKindOfClass:NSNumber.class] ? [item[@"opacity"] floatValue] : 0.95f;
        float fade = [item[@"fade"] isKindOfClass:NSNumber.class] ? [item[@"fade"] floatValue] : 1.0f;

        if ([kind isEqualToString:@"stroke"] || [kind isEqualToString:@"arrow"]) {
            NSArray *pts = [item[@"points"] isKindOfClass:NSArray.class] ? item[@"points"] : @[];
            for (NSUInteger i = 1; i < pts.count && segCount < 256; i++) {
                NSDictionary *a = [pts[i - 1] isKindOfClass:NSDictionary.class] ? pts[i - 1] : nil;
                NSDictionary *b = [pts[i] isKindOfClass:NSDictionary.class] ? pts[i] : nil;
                if (!a || !b) continue;
                KlausInkSegmentGPU seg;
                seg.p0 = simd_make_float2([a[@"x"] floatValue], [a[@"y"] floatValue]);
                seg.p1 = simd_make_float2([b[@"x"] floatValue], [b[@"y"] floatValue]);
                seg.color = col;
                seg.width = width;
                seg.opacity = opacity;
                seg.kind = 0.0f;
                seg.fade = fade;
                [rawSegData appendBytes:&seg length:sizeof(seg)];
                includePt(seg.p0.x, seg.p0.y);
                includePt(seg.p1.x, seg.p1.y);
                segCount++;
            }
            if ([kind isEqualToString:@"arrow"] && pts.count >= 2 && segCount + 2 <= 256) {
                NSDictionary *a = pts[pts.count - 2];
                NSDictionary *b = pts[pts.count - 1];
                simd_float2 p0 = simd_make_float2([a[@"x"] floatValue], [a[@"y"] floatValue]);
                simd_float2 p1 = simd_make_float2([b[@"x"] floatValue], [b[@"y"] floatValue]);
                simd_float2 d = p1 - p0;
                float len = fmaxf(1.0f, simd_length(d));
                simd_float2 u = d / len;
                simd_float2 perp = simd_make_float2(-u.y, u.x);
                float headLen = 16.0f;
                KlausInkSegmentGPU wing1 = { p1, p1 - u * headLen + perp * 9.0f, col, width, opacity, 0.0f, fade };
                KlausInkSegmentGPU wing2 = { p1, p1 - u * headLen - perp * 9.0f, col, width, opacity, 0.0f, fade };
                [rawSegData appendBytes:&wing1 length:sizeof(wing1)];
                [rawSegData appendBytes:&wing2 length:sizeof(wing2)];
                includePt(wing1.p1.x, wing1.p1.y);
                includePt(wing2.p1.x, wing2.p1.y);
                segCount += 2;
            }
        } else if ([kind isEqualToString:@"ring"] && segCount < 256) {
            float rx = [item[@"x"] floatValue];
            float ry = [item[@"y"] floatValue];
            float rad = [item[@"radius"] isKindOfClass:NSNumber.class] ? [item[@"radius"] floatValue] : 28.0f;
            KlausInkSegmentGPU seg;
            seg.p0 = simd_make_float2(rx, ry);
            seg.p1 = simd_make_float2(rad, 0.0f);
            seg.color = col;
            seg.width = width;
            seg.opacity = opacity;
            seg.kind = 1.0f;
            seg.fade = fade;
            [rawSegData appendBytes:&seg length:sizeof(seg)];
            includePt(rx - rad, ry - rad);
            includePt(rx + rad, ry + rad);
            segCount++;
        } else if (([kind isEqualToString:@"box"] || [kind isEqualToString:@"marker"]) && segCount < 256) {
            float x = [item[@"x"] floatValue];
            float y = [item[@"y"] floatValue];
            float bw = [item[@"width"] isKindOfClass:NSNumber.class] ? [item[@"width"] floatValue] : 160.0f;
            float bh = [item[@"height"] isKindOfClass:NSNumber.class] ? [item[@"height"] floatValue] : 80.0f;
            KlausInkSegmentGPU seg;
            seg.p0 = simd_make_float2(x, y);
            seg.p1 = simd_make_float2(x + bw, y + bh);
            seg.color = col;
            seg.width = [item[@"strokeWidth"] isKindOfClass:NSNumber.class] ? [item[@"strokeWidth"] floatValue] : 3.5f;
            seg.opacity = opacity;
            seg.kind = [kind isEqualToString:@"marker"] ? 3.0f : 2.0f;
            seg.fade = fade;
            [rawSegData appendBytes:&seg length:sizeof(seg)];
            includePt(x, y);
            includePt(x + bw, y + bh);
            segCount++;
        }

        NSString *label = [item[@"label"] isKindOfClass:NSString.class] ? item[@"label"] : nil;
        if (label.length) {
            CGFloat lx = [item[@"labelX"] isKindOfClass:NSNumber.class] ? [item[@"labelX"] doubleValue] : [item[@"x"] doubleValue];
            CGFloat ly = [item[@"labelY"] isKindOfClass:NSNumber.class] ? [item[@"labelY"] doubleValue] : [item[@"y"] doubleValue];
            CGFloat pw = MIN(260.0, MAX(120.0, label.length * 9.0 + 48.0));
            CGFloat ph = 32.0;
            NSString *symName = [item[@"symbol"] isKindOfClass:NSString.class] ? item[@"symbol"] : @"hand.tap.fill";
            [platterSpecs addObject:@{
                @"label": label,
                @"symbol": symName,
                @"x": @(lx),
                @"y": @(ly),
                @"w": @(pw),
                @"h": @(ph),
            }];
            includePt(lx, ly);
            includePt(lx + pw, ly + ph);
        }
    }

    // Tight union bounding box around active annotations/platters (+56px glow margin)
    // clamped against the target display (or multi-display union) so secondary displays
    // larger than the primary screen are never clipped.
    CGRect topLeftBounds;
    if (minX <= maxX && minY <= maxY) {
        double pad = 56.0;
        double bx = floor(minX - pad);
        double by = floor(minY - pad);
        double bw = ceil((maxX - minX) + pad * 2.0);
        double bh = ceil((maxY - minY) + pad * 2.0);
        NSSize maxDisplaySize = MaxGuideBoundsForTopLeftCenter((minX + maxX) * 0.5, (minY + maxY) * 0.5);
        bw = fmax(220.0, fmin(bw, maxDisplaySize.width));
        bh = fmax(120.0, fmin(bh, maxDisplaySize.height));
        topLeftBounds = CGRectMake(bx, by, bw, bh);
    } else {
        topLeftBounds = CGRectMake(0, 0, 320, 180);
    }

    NSRect cocoaGuideFrame = ScreenRectFromTopLeft(topLeftBounds, nil);
    if (!self.guidePanel) {
        NSPanel *p = [[NSPanel alloc] initWithContentRect:cocoaGuideFrame
            styleMask:(NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel)
            backing:NSBackingStoreBuffered defer:NO];
        ConfigureNonActivatingPanel(p, YES, captureVisible);
        KlausInkView *iv = [[KlausInkView alloc] initWithFrame:p.contentView.bounds];
        iv.maxRenderScale = 1.0;
        iv.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        p.contentView = iv;
        self.guidePanel = p;
        self.guideInkView = iv;
    } else {
        self.guidePanel.sharingType = captureVisible ? NSWindowSharingReadOnly : NSWindowSharingNone;
        [self.guidePanel setFrame:cocoaGuideFrame display:NO];
        self.guideInkView.frame = self.guidePanel.contentView.bounds;
    }

    // Convert global top-left segment coordinates into guidePanel-local coordinates.
    float originX = (float)topLeftBounds.origin.x;
    float originY = (float)topLeftBounds.origin.y;
    NSMutableData *segData = [NSMutableData dataWithLength:rawSegData.length];
    if (segCount > 0) {
        const KlausInkSegmentGPU *src = (const KlausInkSegmentGPU *)rawSegData.bytes;
        KlausInkSegmentGPU *dst = (KlausInkSegmentGPU *)segData.mutableBytes;
        for (NSUInteger i = 0; i < segCount; i++) {
            KlausInkSegmentGPU s = src[i];
            s.p0 = simd_make_float2(s.p0.x - originX, s.p0.y - originY);
            if (s.kind != 1.0f) { // ring stores (radius, 0) in p1
                s.p1 = simd_make_float2(s.p1.x - originX, s.p1.y - originY);
            }
            dst[i] = s;
        }
    }

    // Reuse pooled platter views across guide updates to eliminate per-cycle view/layer churn.
    NSUInteger activePlatterCount = 0;
    for (NSUInteger idx = 0; idx < platterSpecs.count; idx++) {
        NSDictionary *ps = platterSpecs[idx];
        NSString *label = ps[@"label"];
        NSString *symName = ps[@"symbol"];
        CGFloat lx = [ps[@"x"] doubleValue] - topLeftBounds.origin.x;
        CGFloat ly = [ps[@"y"] doubleValue] - topLeftBounds.origin.y;
        CGFloat pw = [ps[@"w"] doubleValue];
        CGFloat ph = [ps[@"h"] doubleValue];
        CGFloat shadowPad = 12.0;
        NSRect wrapRect = NSMakeRect(lx - shadowPad, topLeftBounds.size.height - ly - ph - shadowPad, pw + shadowPad * 2.0, ph + shadowPad * 2.0);
        NSColor *iconTint = dark
            ? [NSColor colorWithRed:0.42 green:0.78 blue:1.0 alpha:1.0]
            : [NSColor colorWithRed:0.10 green:0.46 blue:0.92 alpha:1.0];

        KlausGuidePlatterView *platterWrap = (idx < self.guidePlatterViews.count)
            ? (KlausGuidePlatterView *)self.guidePlatterViews[idx]
            : nil;
        CALayer *cardLayer = nil;
        KlausSymbolBadgeView *badge = nil;
        CATextLayer *tf = nil;
        if (!platterWrap) {
            platterWrap = [[KlausGuidePlatterView alloc] initWithFrame:wrapRect];
            platterWrap.wantsLayer = YES;
            platterWrap.layer.masksToBounds = NO;

            cardLayer = [CALayer layer];
            cardLayer.frame = CGRectMake(shadowPad, shadowPad, pw, ph);
            cardLayer.cornerRadius = 14.0;
            cardLayer.masksToBounds = NO;
            cardLayer.borderWidth = 1.0;
            [platterWrap.layer addSublayer:cardLayer];

            badge = [[KlausSymbolBadgeView alloc] initWithFrame:NSMakeRect(shadowPad + 10, shadowPad + 7, 18, 18)];
            [platterWrap addSubview:badge];

            tf = KlausMakeStatusTextLayer(CGRectMake(32, 6, pw - 40.0, 20));
            tf.font = (__bridge CFTypeRef)KlausTitleFont();
            tf.fontSize = 13.0;
            [cardLayer addSublayer:tf];

            platterWrap.cardLayer = cardLayer;
            platterWrap.badgeView = badge;
            platterWrap.titleLayer = tf;
            [self.guideInkView addSubview:platterWrap];
            [self.guidePlatterViews addObject:platterWrap];
        } else {
            platterWrap.frame = wrapRect;
            platterWrap.hidden = NO;
            cardLayer = platterWrap.cardLayer;
            badge = platterWrap.badgeView;
            tf = platterWrap.titleLayer;
        }

        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        cardLayer.frame = CGRectMake(shadowPad, shadowPad, pw, ph);
        cardLayer.backgroundColor = (dark
            ? [NSColor colorWithRed:0.10 green:0.12 blue:0.17 alpha:0.84]
            : [NSColor colorWithRed:0.98 green:0.99 blue:1.0 alpha:0.88]).CGColor;
        cardLayer.borderColor = (dark
            ? [NSColor colorWithWhite:1.0 alpha:0.24]
            : [NSColor colorWithRed:0.15 green:0.24 blue:0.38 alpha:0.20]).CGColor;
        cardLayer.shadowColor = [NSColor blackColor].CGColor;
        cardLayer.shadowOpacity = dark ? 0.45f : 0.18f;
        cardLayer.shadowRadius = 7.0;
        cardLayer.shadowOffset = CGSizeMake(0.0, -3.0);
        CGPathRef sp = CGPathCreateWithRoundedRect(CGRectMake(0, 0, pw, ph), 14.0, 14.0, NULL);
        cardLayer.shadowPath = sp;
        CGPathRelease(sp);
        tf.string = label;
        tf.foregroundColor = (dark ? [NSColor colorWithWhite:0.96 alpha:1.0] : [NSColor colorWithWhite:0.12 alpha:1.0]).CGColor;
        tf.frame = CGRectMake(32, 6, pw - 40.0, 20);
        [CATransaction commit];

        badge.symbolName = symName;
        badge.tintColor = iconTint;
        activePlatterCount++;
    }
    for (NSUInteger idx = activePlatterCount; idx < self.guidePlatterViews.count; idx++) {
        self.guidePlatterViews[idx].hidden = YES;
    }

    self.guideInkView.segmentsBuffer = segData;
    self.guideInkView.segmentCount = segCount;
    self.guideInkView.darkTheme = dark;
    self.guideInkView.reducedMotion = reduced;

    KlausShowOverlayPanel(self.guidePanel, YES);
    self.guideActive = YES;
    [self.guideInkView drawNow];
    [self updateDisplayLinkState];

    return @{
        @"ok": @YES,
        @"visible": @YES,
        @"windowNumber": @(self.guidePanel.windowNumber),
        @"segmentCount": @(segCount),
        @"platterCount": @(activePlatterCount),
        @"boundsWidth": @(topLeftBounds.size.width),
        @"boundsHeight": @(topLeftBounds.size.height),
        @"sharingNone": (self.guidePanel.sharingType == NSWindowSharingNone) ? @YES : @NO,
        @"ignoresMouseEvents": self.guidePanel.ignoresMouseEvents ? @YES : @NO,
    };
}

// --- Shared Non-Metal Dialog Panel (Surface 4: Confirm Pill & Surface 5: Permission Guide) ---

static const CGFloat kKlausDialogShadowPad = 16.0;

- (void)ensureDialogPanelWithCaptureVisible:(BOOL)captureVisible {
    if (!self.dialogPanel) {
        const CGFloat pad = kKlausDialogShadowPad;
        NSPanel *p = [[NSPanel alloc] initWithContentRect:NSMakeRect(0, 0, 412 + pad * 2, 48 + pad * 2)
            styleMask:(NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel)
            backing:NSBackingStoreBuffered defer:NO];
        ConfigureNonActivatingPanel(p, NO, captureVisible);
        p.hasShadow = NO;
        NSView *host = [[NSView alloc] initWithFrame:p.contentView.bounds];
        host.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        host.wantsLayer = YES;
        host.layer.backgroundColor = [NSColor clearColor].CGColor;
        host.layer.masksToBounds = NO;

        CALayer *shadowLayer = [CALayer layer];
        shadowLayer.frame = CGRectMake(pad, pad, 412, 48);
        shadowLayer.shadowColor = [NSColor blackColor].CGColor;
        shadowLayer.shadowRadius = 11.0;
        shadowLayer.shadowOffset = CGSizeMake(0.0, -4.0);
        [host.layer addSublayer:shadowLayer];

        CALayer *clipLayer = [CALayer layer];
        clipLayer.frame = CGRectMake(0, 0, 412, 48);
        clipLayer.cornerRadius = 24.0;
        clipLayer.cornerCurve = kCACornerCurveContinuous;
        clipLayer.masksToBounds = YES;
        [shadowLayer addSublayer:clipLayer];

        CALayer *backdrop = KlausCreateBackdropLayer(clipLayer.bounds, 24.0);
        if (backdrop) {
            [clipLayer addSublayer:backdrop];
        }

        CALayer *tintLayer = [CALayer layer];
        tintLayer.frame = clipLayer.bounds;
        tintLayer.cornerRadius = 24.0;
        tintLayer.cornerCurve = kCACornerCurveContinuous;
        tintLayer.borderWidth = 1.0;
        [clipLayer addSublayer:tintLayer];

        p.contentView = host;
        self.dialogPanel = p;
        self.dialogShadowLayer = shadowLayer;
        self.dialogClipLayer = clipLayer;
        self.dialogBackdropLayer = backdrop;
        self.dialogTintLayer = tintLayer;
    } else {
        self.dialogPanel.sharingType = captureVisible ? NSWindowSharingReadOnly : NSWindowSharingNone;
    }
}

- (BOOL)configureDialogSurfaceWidth:(CGFloat)w height:(CGFloat)h radius:(CGFloat)radius dark:(BOOL)dark blurRadius:(double)blurRadius tintAlphaDark:(CGFloat)darkAlpha tintAlphaLight:(CGFloat)lightAlpha shadowRadius:(CGFloat)shadowRadius shadowOffsetY:(CGFloat)shadowOffsetY {
    const CGFloat pad = kKlausDialogShadowPad;
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    self.dialogShadowLayer.frame = CGRectMake(pad, pad, w, h);
    self.dialogShadowLayer.shadowOpacity = dark ? 0.40f : 0.20f;
    self.dialogShadowLayer.shadowRadius = shadowRadius;
    self.dialogShadowLayer.shadowOffset = CGSizeMake(0.0, shadowOffsetY);
    CGPathRef sp = CGPathCreateWithRoundedRect(CGRectMake(0, 0, w, h), radius, radius, NULL);
    self.dialogShadowLayer.shadowPath = sp;
    CGPathRelease(sp);

    self.dialogClipLayer.frame = CGRectMake(0, 0, w, h);
    self.dialogClipLayer.cornerRadius = radius;
    if (self.dialogBackdropLayer) {
        self.dialogBackdropLayer.frame = CGRectMake(0, 0, w, h);
        self.dialogBackdropLayer.cornerRadius = radius;
    }
    self.dialogTintLayer.frame = CGRectMake(0, 0, w, h);
    self.dialogTintLayer.cornerRadius = radius;
    self.dialogTintLayer.backgroundColor = (dark
        ? [NSColor colorWithRed:0.10 green:0.12 blue:0.16 alpha:darkAlpha]
        : [NSColor colorWithRed:0.97 green:0.98 blue:1.0 alpha:lightAlpha]).CGColor;
    self.dialogTintLayer.borderColor = (dark
        ? [NSColor colorWithWhite:1.0 alpha:0.24]
        : [NSColor colorWithRed:0.16 green:0.24 blue:0.36 alpha:0.18]).CGColor;
    [CATransaction commit];
    return KlausSetBackdropActive(self.dialogBackdropLayer, YES, blurRadius);
}

- (void)onConfirmAllowClicked:(id)sender {
    (void)sender;
    NSString *rid = self.confirmRequestId ?: @"";
    [self hideConfirmPill];
    EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"confirmPill", @"action": @"allow", @"requestId": rid, @"method": @"click"});
}

- (void)onConfirmDenyClicked:(id)sender {
    (void)sender;
    NSString *rid = self.confirmRequestId ?: @"";
    [self hideConfirmPill];
    EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"confirmPill", @"action": @"deny", @"requestId": rid, @"method": @"cancel"});
}

- (void)hideConfirmPill {
    self.confirmContainer.hidden = YES;
    self.confirmActive = NO;
    self.confirmDeadline = 0;
    self.confirmRequestId = nil;
    if (!self.permActive) {
        KlausSetBackdropActive(self.dialogBackdropLayer, NO, 0.0);
        KlausHideOverlayPanel(self.dialogPanel);
    }
    [self updateDisplayLinkState];
}

- (void)hidePermissionGuide {
    self.permContainer.hidden = YES;
    self.permActive = NO;
    if (!self.confirmActive) {
        KlausSetBackdropActive(self.dialogBackdropLayer, NO, 0.0);
        KlausHideOverlayPanel(self.dialogPanel);
    }
}

- (NSDictionary *)handleConfirmPill:(NSDictionary *)args {
    // Allow deterministic verification of the exact key-classification guard in real-binary tests.
    if ([args[@"testKeyEvent"] isKindOfClass:NSDictionary.class]) {
        NSDictionary *kev = args[@"testKeyEvent"];
        unsigned short keyCode = (unsigned short)[kev[@"keyCode"] unsignedIntValue];
        NSEventModifierFlags mods = (NSEventModifierFlags)[kev[@"modifiers"] unsignedLongLongValue];
        BOOL isRepeat = [kev[@"isRepeat"] boolValue];
        NSString *action = KlausClassifyConfirmKeyEvent(keyCode, mods, isRepeat);
        if (action && self.confirmActive) {
            NSString *rid = self.confirmRequestId ?: @"";
            [self hideConfirmPill];
            EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"confirmPill", @"action": action, @"requestId": rid, @"method": @"keyboard"});
            return @{@"ok": @YES, @"accepted": @YES, @"action": action, @"stillActive": @NO};
        }
        return @{@"ok": @YES, @"accepted": @NO, @"action": @"", @"stillActive": self.confirmActive ? @YES : @NO};
    }

    BOOL visible = args[@"visible"] ? [args[@"visible"] boolValue] : YES;
    if (!visible) {
        [self hideConfirmPill];
        return @{@"ok": @YES, @"visible": @NO};
    }
    NSString *theme = [args[@"theme"] isKindOfClass:NSString.class] ? args[@"theme"] : self.themePref;
    BOOL dark = IsDarkThemeForPreference(theme);
    BOOL captureVisible = [args[@"captureVisible"] boolValue];

    [self ensureDialogPanelWithCaptureVisible:captureVisible];
    if (self.permActive) {
        self.permContainer.hidden = YES;
        self.permActive = NO;
    }

    const CGFloat pad = kKlausDialogShadowPad;
    const CGFloat w = 412.0, h = 48.0, radius = 24.0;
    const CGFloat winW = w + pad * 2.0, winH = h + pad * 2.0;

    if (!self.confirmContainer) {
        NSView *box = [[NSView alloc] initWithFrame:NSMakeRect(pad, pad, w, h)];
        box.wantsLayer = YES;
        box.layer.backgroundColor = [NSColor clearColor].CGColor;

        CALayer *ringLayer = [CALayer layer];
        ringLayer.frame = CGRectMake(13.0, 12.0, 24.0, 24.0);
        ringLayer.contentsScale = 2.0;
        [box.layer addSublayer:ringLayer];

        CATextLayer *t = KlausMakeStatusTextLayer(CGRectMake(44, 13, 174, 20));
        t.font = (__bridge CFTypeRef)KlausTitleFont();
        t.fontSize = 13.0;
        t.string = @"Click";
        [box.layer addSublayer:t];

        CATextLayer *tm = KlausMakeStatusTextLayer(CGRectMake(224, 13, 76, 20));
        tm.string = @"3.0s · Tab";
        [box.layer addSublayer:tm];

        KlausPillButton *allow = [[KlausPillButton alloc] initWithTitle:@"Tab" target:self action:@selector(onConfirmAllowClicked:)];
        allow.tag = 601;
        allow.primary = YES;
        allow.frame = NSMakeRect(304, 11, 48, 26);
        [box addSubview:allow];

        KlausPillButton *deny = [[KlausPillButton alloc] initWithTitle:@"Esc" target:self action:@selector(onConfirmDenyClicked:)];
        deny.tag = 602;
        deny.frame = NSMakeRect(356, 11, 44, 26);
        [box addSubview:deny];

        [self.dialogPanel.contentView addSubview:box];
        self.confirmContainer = box;
        self.confirmRingLayer = ringLayer;
        self.confirmTitleLayer = t;
        self.confirmTimerLayer = tm;
    }

    self.confirmContainer.hidden = NO;
    self.confirmContainer.frame = NSMakeRect(pad, pad, w, h);
    self.confirmDarkTheme = dark;
    BOOL blurApplied = [self configureDialogSurfaceWidth:w height:h radius:radius dark:dark blurRadius:14.0 tintAlphaDark:0.72 tintAlphaLight:0.80 shadowRadius:11.0 shadowOffsetY:-4.0];

    KlausPillButton *cAllow = [self.confirmContainer viewWithTag:601];
    if ([cAllow isKindOfClass:KlausPillButton.class]) [cAllow applyThemeDark:dark];
    KlausPillButton *cDeny = [self.confirmContainer viewWithTag:602];
    if ([cDeny isKindOfClass:KlausPillButton.class]) [cDeny applyThemeDark:dark];

    self.confirmRequestId = [args[@"requestId"] isKindOfClass:NSString.class] ? args[@"requestId"] : @"";
    NSString *label = [args[@"label"] isKindOfClass:NSString.class] ? args[@"label"] : @"Confirm Action";
    double timeoutMs = [args[@"timeoutMs"] isKindOfClass:NSNumber.class] ? [args[@"timeoutMs"] doubleValue] : 3000.0;
    BOOL autoCountdown = [args[@"autoCountdown"] isKindOfClass:NSNumber.class] ? [args[@"autoCountdown"] boolValue] : NO;
    self.confirmDurationSec = fmax(0.5, timeoutMs / 1000.0);
    self.confirmDeadline = autoCountdown ? (CFAbsoluteTimeGetCurrent() + self.confirmDurationSec) : 0;
    double initialProgress = [args[@"progress"] isKindOfClass:NSNumber.class] ? [args[@"progress"] doubleValue] : 0.72;
    KlausUpdateConfirmRingLayer(self.confirmRingLayer, (CGFloat)fmin(1.0, fmax(0.05, autoCountdown ? 1.0 : initialProgress)), dark);
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    self.confirmTitleLayer.string = label;
    self.confirmTitleLayer.foregroundColor = (dark ? [NSColor colorWithWhite:0.96 alpha:1.0] : [NSColor colorWithWhite:0.12 alpha:1.0]).CGColor;
    self.confirmTimerLayer.string = [NSString stringWithFormat:@"%.1fs · Tab", self.confirmDurationSec];
    self.confirmTimerLayer.foregroundColor = (dark ? [NSColor colorWithWhite:0.74 alpha:1.0] : [NSColor colorWithWhite:0.35 alpha:1.0]).CGColor;
    [CATransaction commit];

    CGFloat x = [args[@"x"] isKindOfClass:NSNumber.class] ? [args[@"x"] doubleValue] : 560.0;
    CGFloat y = [args[@"y"] isKindOfClass:NSNumber.class] ? [args[@"y"] doubleValue] : 380.0;
    NSRect frame = ScreenRectFromTopLeft(NSMakeRect(x - pad, y - pad, winW, winH), nil);
    [self.dialogPanel setFrame:frame display:NO];
    KlausShowOverlayPanel(self.dialogPanel, NO);
    self.confirmActive = YES;

    if (!self.confirmKeyMonitor) {
        __weak KlausOverlayManager *weakSelf = self;
        self.confirmKeyMonitor = [NSEvent addGlobalMonitorForEventsMatchingMask:NSEventMaskKeyDown handler:^(NSEvent *ev) {
            KlausOverlayManager *s = weakSelf;
            if (!s || !s.confirmActive) return;
            NSString *action = KlausClassifyConfirmKeyEvent(ev.keyCode, ev.modifierFlags, ev.isARepeat);
            if (!action) return;
            NSString *rid = s.confirmRequestId ?: @"";
            [s hideConfirmPill];
            EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"confirmPill", @"action": action, @"requestId": rid, @"method": @"keyboard"});
        }];
    }
    [self updateDisplayLinkState];

    return @{
        @"ok": @YES,
        @"visible": @YES,
        @"windowNumber": @(self.dialogPanel.windowNumber),
        @"sharingNone": (self.dialogPanel.sharingType == NSWindowSharingNone) ? @YES : @NO,
        @"hasShadow": @YES,
        @"roundedShadow": @YES,
        @"windowShadow": self.dialogPanel.hasShadow ? @YES : @NO,
        @"backgroundBlurApplied": blurApplied ? @YES : @NO,
        @"backgroundBlurRadius": @(14),
        @"backgroundBlurEngine": self.dialogBackdropLayer ? @"CABackdropLayer" : @"translucent",
        @"bounds": @{@"x": @(x), @"y": @(y), @"width": @(w), @"height": @(h)},
        @"hoverPauseSupported": @NO,
        @"label": label,
        @"timeoutMs": @(timeoutMs),
        @"autoCountdown": autoCountdown ? @YES : @NO,
        @"progressRing": @YES,
    };
}

// --- Surface 5: Native AppKit Spring Permission Guide ---

- (void)onPermOpenSettingsClicked:(id)sender {
    (void)sender;
    NSString *kind = self.permFocusedKind ?: @"accessibility";
    NSString *urlStr = @"x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";
    if ([kind isEqualToString:@"screenRecording"]) {
        urlStr = @"x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";
    } else if ([kind isEqualToString:@"microphone"]) {
        urlStr = @"x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone";
    }
    [NSWorkspace.sharedWorkspace openURL:[NSURL URLWithString:urlStr]];
    EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"permissionGuide", @"action": @"openSettings", @"permission": kind});
}

- (void)onPermRestartClicked:(id)sender {
    (void)sender;
    [self hidePermissionGuide];
    EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"permissionGuide", @"action": @"restart"});
}

- (void)onPermDismissClicked:(id)sender {
    (void)sender;
    [self hidePermissionGuide];
    EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"permissionGuide", @"action": @"dismiss"});
}

- (NSDictionary *)handlePermissionGuide:(NSDictionary *)args {
    BOOL visible = args[@"visible"] ? [args[@"visible"] boolValue] : YES;
    if (!visible) {
        [self hidePermissionGuide];
        return @{@"ok": @YES, @"visible": @NO};
    }
    NSString *theme = [args[@"theme"] isKindOfClass:NSString.class] ? args[@"theme"] : self.themePref;
    BOOL dark = IsDarkThemeForPreference(theme);
    BOOL reduced = EffectiveReducedMotion(args[@"reducedMotion"]);
    BOOL captureVisible = [args[@"captureVisible"] boolValue];
    BOOL zh = [args[@"language"] isKindOfClass:NSString.class] && [args[@"language"] isEqualToString:@"zh"];
    NSString *kind = [args[@"focusedKind"] isKindOfClass:NSString.class] ? args[@"focusedKind"] : @"accessibility";
    self.permFocusedKind = kind;

    // Permission onboarding is mutually exclusive with active screen-control surfaces;
    // hide them while keeping persistent NSPanel instances.
    if (self.receiptActive || self.receiptOverlayView) {
        self.receiptDismissGen += 1;
        self.receiptOverlayView.hidden = YES;
        self.receiptActive = NO;
    }
    if (self.islandActive || self.islandPanel) {
        self.islandContainer.hidden = YES;
        [self.islandHaloView destroyDrawableBacking];
        KlausHideOverlayPanel(self.islandPanel);
        self.islandActive = NO;
        self.islandAnimating = NO;
    }
    if (self.pointerActive || self.pointerPanel) {
        [self.pointerView destroyDrawableBacking];
        KlausHideOverlayPanel(self.pointerPanel);
        self.pointerActive = NO;
    }
    if (self.guideActive || self.guidePanel) {
        for (NSView *v in self.guidePlatterViews) v.hidden = YES;
        [self.guideInkView destroyDrawableBacking];
        KlausHideOverlayPanel(self.guidePanel);
        self.guideActive = NO;
    }
    if (self.confirmActive) {
        self.confirmContainer.hidden = YES;
        self.confirmActive = NO;
        self.confirmDeadline = 0;
        self.confirmRequestId = nil;
    }
    malloc_zone_pressure_relief(NULL, 0);

    [self ensureDialogPanelWithCaptureVisible:captureVisible];
    const CGFloat pad = kKlausDialogShadowPad;
    const CGFloat w = 382.0, h = 266.0, radius = 18.0;
    const CGFloat winW = w + pad * 2.0, winH = h + pad * 2.0;

    if (!self.permContainer) {
        NSView *box = [[NSView alloc] initWithFrame:NSMakeRect(pad, pad, w, h)];
        box.wantsLayer = YES;
        box.layer.backgroundColor = [NSColor clearColor].CGColor;

        CATextLayer *t = KlausMakeStatusTextLayer(CGRectMake(18, 226, 346, 22));
        t.font = (__bridge CFTypeRef)KlausTitleFont();
        t.fontSize = 13.0;
        [box.layer addSublayer:t];

        CATextLayer *sub = KlausMakeStatusTextLayer(CGRectMake(18, 180, 346, 40));
        sub.wrapped = YES;
        [box.layer addSublayer:sub];

        KlausDraggableAppView *drag = [[KlausDraggableAppView alloc] initWithFrame:NSMakeRect(18, 118, 346, 52)];
        drag.wantsLayer = YES;
        drag.layer.cornerRadius = 12.0;
        drag.layer.borderWidth = 1.0;
        KlausSymbolBadgeView *iconView = [[KlausSymbolBadgeView alloc] initWithFrame:NSMakeRect(10, 8, 36, 36)];
        iconView.symbolName = @"app.badge.checkmark";
        iconView.tintColor = [NSColor colorWithRed:0.12 green:0.50 blue:0.96 alpha:1.0];
        [drag addSubview:iconView];
        CATextLayer *dragLbl = KlausMakeStatusTextLayer(CGRectMake(54, 15, 280, 20));
        dragLbl.font = (__bridge CFTypeRef)KlausTitleFont();
        dragLbl.fontSize = 13.0;
        dragLbl.string = @"Drag Klaus.app into System Settings";
        [drag.layer addSublayer:dragLbl];
        [box addSubview:drag];

        // Lightweight pure CATextLayer status indicators (zero extra NSView wrappers).
        CATextLayer *axTitle = KlausMakeStatusTextLayer(CGRectMake(18, 85, 86, 20));
        CATextLayer *axVal = KlausMakeStatusTextLayer(CGRectMake(104, 85, 62, 20));
        CATextLayer *srTitle = KlausMakeStatusTextLayer(CGRectMake(174, 85, 114, 20));
        CATextLayer *srVal = KlausMakeStatusTextLayer(CGRectMake(290, 85, 74, 20));
        CATextLayer *micTitle = KlausMakeStatusTextLayer(CGRectMake(18, 63, 86, 20));
        CATextLayer *micVal = KlausMakeStatusTextLayer(CGRectMake(104, 63, 74, 20));
        [box.layer addSublayer:axTitle];
        [box.layer addSublayer:axVal];
        [box.layer addSublayer:srTitle];
        [box.layer addSublayer:srVal];
        [box.layer addSublayer:micTitle];
        [box.layer addSublayer:micVal];

        KlausPillButton *openBtn = [[KlausPillButton alloc] initWithTitle:@"Open Settings" target:self action:@selector(onPermOpenSettingsClicked:)];
        openBtn.tag = 702;
        openBtn.primary = YES;
        openBtn.frame = NSMakeRect(18, 16, 152, 30);
        [box addSubview:openBtn];

        KlausPillButton *restartBtn = [[KlausPillButton alloc] initWithTitle:@"Restart App" target:self action:@selector(onPermRestartClicked:)];
        restartBtn.tag = 704;
        restartBtn.frame = NSMakeRect(178, 16, 108, 30);
        [box addSubview:restartBtn];

        KlausPillButton *closeBtn = [[KlausPillButton alloc] initWithTitle:@"Close" target:self action:@selector(onPermDismissClicked:)];
        closeBtn.tag = 703;
        closeBtn.frame = NSMakeRect(294, 16, 70, 30);
        [box addSubview:closeBtn];

        [self.dialogPanel.contentView addSubview:box];
        self.permContainer = box;
        self.permTitleLayer = t;
        self.permSubtitleLayer = sub;
        self.permDragLabelLayer = dragLbl;
        self.permAxTitleLayer = axTitle;
        self.permAxValueLayer = axVal;
        self.permSrTitleLayer = srTitle;
        self.permSrValueLayer = srVal;
        self.permMicTitleLayer = micTitle;
        self.permMicValueLayer = micVal;
        self.permDragView = drag;
    }

    self.permContainer.hidden = NO;
    self.permContainer.frame = NSMakeRect(pad, pad, w, h);
    BOOL blurApplied = [self configureDialogSurfaceWidth:w height:h radius:radius dark:dark blurRadius:16.0 tintAlphaDark:0.76 tintAlphaLight:0.84 shadowRadius:12.0 shadowOffsetY:-5.0];

    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    self.permDragView.darkTheme = dark;
    self.permDragView.appBundlePath = [args[@"appBundlePath"] isKindOfClass:NSString.class] ? args[@"appBundlePath"] : @"/Applications/Klaus.app";
    self.permDragView.layer.backgroundColor = (dark ? [NSColor colorWithWhite:1.0 alpha:0.08] : [NSColor colorWithWhite:0.0 alpha:0.05]).CGColor;
    self.permDragView.layer.borderColor = (dark ? [NSColor colorWithWhite:1.0 alpha:0.18] : [NSColor colorWithWhite:0.0 alpha:0.12]).CGColor;
    [CATransaction commit];

    // Prefer host-reported main-app TCC status over helper process probes when provided.
    NSString *axStatus = [args[@"accessibility"] isKindOfClass:NSString.class]
        ? args[@"accessibility"]
        : (AXIsProcessTrusted() ? @"granted" : @"denied");
    NSString *srStatus = [args[@"screenRecording"] isKindOfClass:NSString.class]
        ? args[@"screenRecording"]
        : (CGPreflightScreenCaptureAccess() ? @"granted" : @"denied");
    NSString *micStatus = [args[@"microphone"] isKindOfClass:NSString.class]
        ? args[@"microphone"]
        : @"unknown";
    BOOL axOk = [axStatus isEqualToString:@"granted"];
    BOOL srOk = [srStatus isEqualToString:@"granted"];
    BOOL micOk = [micStatus isEqualToString:@"granted"];

    NSColor *labelCol = dark ? [NSColor colorWithWhite:0.78 alpha:1.0] : [NSColor colorWithWhite:0.32 alpha:1.0];
    NSColor *readyCol = dark ? [NSColor colorWithRed:0.24 green:0.84 blue:0.56 alpha:1.0] : [NSColor colorWithRed:0.07 green:0.52 blue:0.28 alpha:1.0];
    NSColor *pendingCol = dark ? [NSColor colorWithRed:0.98 green:0.75 blue:0.24 alpha:1.0] : [NSColor colorWithRed:0.76 green:0.42 blue:0.04 alpha:1.0];
    NSColor *unknownCol = dark ? [NSColor colorWithRed:0.45 green:0.76 blue:1.0 alpha:1.0] : [NSColor colorWithRed:0.12 green:0.42 blue:0.82 alpha:1.0];

    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    self.permDragLabelLayer.string = zh ? @"按住拖拽 Klaus.app 到系统设置列表" : @"Drag Klaus.app into System Settings";
    self.permDragLabelLayer.foregroundColor = (dark ? [NSColor colorWithWhite:0.95 alpha:1.0] : [NSColor colorWithWhite:0.14 alpha:1.0]).CGColor;
    self.permTitleLayer.string = zh ? @"开启屏幕协作系统权限" : @"Enable Screen Companion Permissions";
    self.permTitleLayer.foregroundColor = (dark ? [NSColor colorWithWhite:0.96 alpha:1.0] : [NSColor colorWithWhite:0.10 alpha:1.0]).CGColor;
    self.permSubtitleLayer.string = zh
        ? @"将下方 Klaus.app 图标拖入系统设置列表，或点击按钮直达对应权限面板。"
        : @"Drag the Klaus.app icon below into System Settings, or jump directly to the permission pane.";
    self.permSubtitleLayer.foregroundColor = (dark ? [NSColor colorWithWhite:0.78 alpha:1.0] : [NSColor colorWithWhite:0.28 alpha:1.0]).CGColor;
    void (^applyStatusLayer)(CATextLayer *, CATextLayer *, NSString *, BOOL, NSString *) = ^(CATextLayer *tLbl, CATextLayer *vLbl, NSString *titleText, BOOL granted, NSString *raw) {
        tLbl.string = titleText;
        tLbl.foregroundColor = labelCol.CGColor;
        vLbl.string = granted ? (zh ? @"已开启" : @"Ready")
            : ([raw isEqualToString:@"unknown"] ? (zh ? @"待确认" : @"Unknown") : (zh ? @"待开启" : @"Pending"));
        NSColor *vc = granted ? readyCol : ([raw isEqualToString:@"unknown"] ? unknownCol : pendingCol);
        vLbl.foregroundColor = vc.CGColor;
    };
    if (zh) {
        self.permAxTitleLayer.frame = CGRectMake(18, 85, 62, 20);
        self.permAxValueLayer.frame = CGRectMake(80, 85, 64, 20);
        self.permSrTitleLayer.frame = CGRectMake(160, 85, 62, 20);
        self.permSrValueLayer.frame = CGRectMake(222, 85, 64, 20);
        self.permMicTitleLayer.frame = CGRectMake(18, 63, 62, 20);
        self.permMicValueLayer.frame = CGRectMake(80, 63, 64, 20);
    } else {
        self.permAxTitleLayer.frame = CGRectMake(18, 85, 86, 20);
        self.permAxValueLayer.frame = CGRectMake(104, 85, 62, 20);
        self.permSrTitleLayer.frame = CGRectMake(174, 85, 114, 20);
        self.permSrValueLayer.frame = CGRectMake(290, 85, 74, 20);
        self.permMicTitleLayer.frame = CGRectMake(18, 63, 86, 20);
        self.permMicValueLayer.frame = CGRectMake(104, 63, 74, 20);
    }
    applyStatusLayer(self.permAxTitleLayer, self.permAxValueLayer, zh ? @"辅助功能:" : @"Accessibility:", axOk, axStatus);
    applyStatusLayer(self.permSrTitleLayer, self.permSrValueLayer, zh ? @"屏幕录制:" : @"Screen Recording:", srOk, srStatus);
    applyStatusLayer(self.permMicTitleLayer, self.permMicValueLayer, zh ? @"麦克风:" : @"Microphone:", micOk, micStatus);
    [CATransaction commit];
    KlausPillButton *openBtn = [self.permContainer viewWithTag:702];
    if ([openBtn isKindOfClass:KlausPillButton.class]) { [openBtn setTitle:zh ? @"打开系统设置" : @"Open Settings"]; [openBtn applyThemeDark:dark]; }
    KlausPillButton *restartBtn = [self.permContainer viewWithTag:704];
    if ([restartBtn isKindOfClass:KlausPillButton.class]) { [restartBtn setTitle:zh ? @"重启生效" : @"Restart App"]; [restartBtn applyThemeDark:dark]; }
    KlausPillButton *closeBtn = [self.permContainer viewWithTag:703];
    if ([closeBtn isKindOfClass:KlausPillButton.class]) { [closeBtn setTitle:zh ? @"关闭" : @"Close"]; [closeBtn applyThemeDark:dark]; }

    NSScreen *scr = PrimaryGlobalScreen();
    NSRect wa = scr ? scr.visibleFrame : NSMakeRect(0, 0, 1440, 900);
    CGFloat x = NSMaxX(wa) - w - 24.0;
    CGFloat y = NSMaxY(wa) - h - 64.0;
    if ([args[@"settingsBounds"] isKindOfClass:NSDictionary.class]) {
        NSDictionary *sb = args[@"settingsBounds"];
        CGFloat sx = [sb[@"x"] doubleValue] + [sb[@"width"] doubleValue] + 16.0;
        CGFloat sy = [sb[@"y"] doubleValue] + 24.0;
        if (sx + w <= NSMaxX(wa)) {
            NSRect target = ScreenRectFromTopLeft(NSMakeRect(sx, sy, w, h), nil);
            x = target.origin.x;
            y = target.origin.y;
        }
    }

    NSRect winFrame = NSMakeRect(x - pad, y - pad, winW, winH);
    if (!reduced && self.permActive) {
        [NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
            ctx.duration = 0.25;
            ctx.timingFunction = [CAMediaTimingFunction functionWithControlPoints:0.22f :1.0f :0.36f :1.0f];
            [[self.dialogPanel animator] setFrame:winFrame display:NO];
        } completionHandler:nil];
    } else {
        [self.dialogPanel setFrame:winFrame display:NO];
    }

    KlausShowOverlayPanel(self.dialogPanel, NO);
    self.permActive = YES;
    [self updateDisplayLinkState];

    return @{
        @"ok": @YES,
        @"visible": @YES,
        @"windowNumber": @(self.dialogPanel.windowNumber),
        @"sharingNone": (self.dialogPanel.sharingType == NSWindowSharingNone) ? @YES : @NO,
        @"hasShadow": @YES,
        @"roundedShadow": @YES,
        @"windowShadow": self.dialogPanel.hasShadow ? @YES : @NO,
        @"backgroundBlurApplied": blurApplied ? @YES : @NO,
        @"backgroundBlurRadius": @(16),
        @"backgroundBlurEngine": self.dialogBackdropLayer ? @"CABackdropLayer" : @"translucent",
        @"bounds": @{@"x": @(x), @"y": @(PrimaryGlobalScreen() ? (NSMaxY(PrimaryGlobalScreen().frame) - y - h) : y), @"width": @(w), @"height": @(h)},
        @"accessibility": axOk ? @YES : @NO,
        @"screenRecording": srOk ? @YES : @NO,
        @"microphone": micOk ? @YES : @NO,
        @"accessibilityStatus": axStatus,
        @"screenRecordingStatus": srStatus,
        @"microphoneStatus": micStatus,
        @"restartButton": @YES,
        @"nativeDraggable": @YES,
    };
}

// --- Snapshot PNG writer for deterministic visual verification ---

- (NSDictionary *)handleSnapshot:(NSDictionary *)args {
    NSString *surface = [args[@"surface"] isKindOfClass:NSString.class] ? args[@"surface"] : @"companionIsland";
    NSString *outPath = [args[@"outputPath"] isKindOfClass:NSString.class] ? args[@"outputPath"] : @"";
    if (!outPath.length) return @{@"ok": @NO, @"error": @"outputPath is required"};

    NSView *targetView = nil;
    KlausMetalView *metalSubView = nil;
    if ([surface isEqualToString:@"companionIsland"] && self.islandActive) { targetView = self.islandContainer; metalSubView = self.islandHaloView; }
    else if ([surface isEqualToString:@"receiptCard"] && self.receiptActive) { targetView = self.receiptOverlayView; metalSubView = self.islandHaloView; }
    else if ([surface isEqualToString:@"pointer"] && self.pointerActive) { targetView = self.pointerPanel.contentView; metalSubView = self.pointerView; }
    else if ([surface isEqualToString:@"guide"] && self.guideActive) { targetView = self.guidePanel.contentView; metalSubView = self.guideInkView; }
    else if ([surface isEqualToString:@"confirmPill"] && self.confirmActive) { targetView = self.dialogPanel.contentView; }
    else if ([surface isEqualToString:@"permissionGuide"] && self.permActive) { targetView = self.dialogPanel.contentView; }

    if (!targetView) return @{@"ok": @NO, @"error": @"Target overlay surface is not active"};
    [CATransaction flush];

    NSData *png = nil;
    if ([surface isEqualToString:@"pointer"]) {
        png = [metalSubView renderSnapshotPngData];
    } else if ([surface isEqualToString:@"companionIsland"] && self.islandActive) {
        NSRect b = targetView.bounds;
        CGFloat scale = targetView.window.backingScaleFactor ?: 2.0;
        NSUInteger pw = (NSUInteger)MAX(1.0, floor(b.size.width * scale));
        NSUInteger ph = (NSUInteger)MAX(1.0, floor(b.size.height * scale));
        NSBitmapImageRep *outRep = [[NSBitmapImageRep alloc]
            initWithBitmapDataPlanes:NULL pixelsWide:(NSInteger)pw pixelsHigh:(NSInteger)ph
            bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO
            colorSpaceName:NSCalibratedRGBColorSpace bytesPerRow:0 bitsPerPixel:0];
        outRep.size = b.size;
        [NSGraphicsContext saveGraphicsState];
        [NSGraphicsContext setCurrentContext:[NSGraphicsContext graphicsContextWithBitmapImageRep:outRep]];
        [[NSColor clearColor] setFill];
        NSRectFill(b);
        CGContextRef cgCtx = NSGraphicsContext.currentContext.CGContext;
        CGFloat snapRadius = self.islandBorderLayer ? self.islandBorderLayer.cornerRadius : (self.islandClipLayer ? self.islandClipLayer.cornerRadius : 24.0);
        if (cgCtx) {
            CGContextSaveGState(cgCtx);
            CGPathRef clipPath = CGPathCreateWithRoundedRect(b, snapRadius, snapRadius, NULL);
            CGContextAddPath(cgCtx, clipPath);
            CGContextClip(cgCtx);
            if (self.islandClipLayer && !self.islandClipLayer.hidden && self.islandTintLayer) {
                [self.islandTintLayer renderInContext:cgCtx];
            } else if (self.islandPublicGlassView && !self.islandPublicGlassView.hidden) {
                NSColor *glassFill = self.islandDarkTheme
                    ? [NSColor colorWithRed:0.10 green:0.12 blue:0.16 alpha:0.76]
                    : [NSColor colorWithRed:0.95 green:0.96 blue:0.98 alpha:0.78];
                [glassFill setFill];
                NSRectFill(b);
            }
            CGPathRelease(clipPath);
            CGContextRestoreGState(cgCtx);
        }
        if (metalSubView) {
            NSData *metalPng = [metalSubView renderSnapshotPngData];
            NSImage *metalImg = metalPng ? [[NSImage alloc] initWithData:metalPng] : nil;
            NSRect haloRect = self.islandRootView
                ? [self.islandRootView convertRect:metalSubView.frame toView:targetView]
                : b;
            [metalImg drawInRect:haloRect fromRect:NSZeroRect operation:NSCompositingOperationSourceOver fraction:1.0];
        }
        if (cgCtx && self.islandBorderLayer && !self.islandBorderLayer.hidden) {
            [self.islandBorderLayer renderInContext:cgCtx];
        }
        for (NSView *sub in targetView.subviews) {
            if (sub.hidden) continue;
            NSRect sf = sub.frame;
            if (cgCtx && sub.layer && (sub == self.islandComposerBox || sub == self.islandReplyBox)) {
                CGContextSaveGState(cgCtx);
                CGContextTranslateCTM(cgCtx, sf.origin.x, sf.origin.y);
                [sub.layer renderInContext:cgCtx];
                for (NSView *child in sub.subviews) {
                    if (child.hidden) continue;
                    NSBitmapImageRep *cRep = [child bitmapImageRepForCachingDisplayInRect:child.bounds];
                    if (cRep) {
                        [child cacheDisplayInRect:child.bounds toBitmapImageRep:cRep];
                        [cRep drawInRect:child.frame fromRect:NSZeroRect operation:NSCompositingOperationSourceOver fraction:1.0 respectFlipped:NO hints:nil];
                    }
                }
                CGContextRestoreGState(cgCtx);
            } else {
                NSBitmapImageRep *subRep = [sub bitmapImageRepForCachingDisplayInRect:sub.bounds];
                if (subRep) {
                    [sub cacheDisplayInRect:sub.bounds toBitmapImageRep:subRep];
                    [subRep drawInRect:sf fromRect:NSZeroRect operation:NSCompositingOperationSourceOver fraction:1.0 respectFlipped:NO hints:nil];
                }
            }
        }
        [NSGraphicsContext restoreGraphicsState];
        png = [outRep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
    } else {
        NSRect b = targetView.bounds;
        CGFloat scale = targetView.window.backingScaleFactor ?: 2.0;
        if ([surface isEqualToString:@"guide"]) scale = 1.0;
        NSUInteger pw = (NSUInteger)MAX(1.0, floor(b.size.width * scale));
        NSUInteger ph = (NSUInteger)MAX(1.0, floor(b.size.height * scale));
        NSBitmapImageRep *outRep = [[NSBitmapImageRep alloc]
            initWithBitmapDataPlanes:NULL pixelsWide:(NSInteger)pw pixelsHigh:(NSInteger)ph
            bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO
            colorSpaceName:NSCalibratedRGBColorSpace bytesPerRow:0 bitsPerPixel:0];
        outRep.size = b.size;
        [NSGraphicsContext saveGraphicsState];
        [NSGraphicsContext setCurrentContext:[NSGraphicsContext graphicsContextWithBitmapImageRep:outRep]];
        [[NSColor clearColor] setFill];
        NSRectFill(b);

        if (metalSubView) {
            NSData *metalPng = [metalSubView renderSnapshotPngData];
            NSImage *metalImg = metalPng ? [[NSImage alloc] initWithData:metalPng] : nil;
            [metalImg drawInRect:b fromRect:NSZeroRect operation:NSCompositingOperationSourceOver fraction:1.0];
            // Composite AppKit subviews (labels, buttons, frosted guide platters + SF Symbols) cleanly over Metal.
            NSArray<NSView *> *subviewsToComposite = [surface isEqualToString:@"guide"]
                ? self.guidePlatterViews
                : targetView.subviews;
            for (NSView *sub in subviewsToComposite) {
                if (sub == metalSubView || sub.hidden) continue;
                NSRect sf = sub.frame;
                CGContextRef cgCtx = NSGraphicsContext.currentContext.CGContext;
                if (cgCtx && sub.layer && [sub isKindOfClass:KlausGuidePlatterView.class]) {
                    CGContextSaveGState(cgCtx);
                    CGContextTranslateCTM(cgCtx, sf.origin.x, sf.origin.y);
                    [sub.layer renderInContext:cgCtx];
                    CGContextRestoreGState(cgCtx);
                } else {
                    NSBitmapImageRep *subRep = [sub bitmapImageRepForCachingDisplayInRect:sub.bounds];
                    if (subRep) {
                        [sub cacheDisplayInRect:sub.bounds toBitmapImageRep:subRep];
                        [subRep drawInRect:sf fromRect:NSZeroRect operation:NSCompositingOperationSourceOver fraction:1.0 respectFlipped:NO hints:nil];
                    }
                }
            }
        } else {
            CGContextRef cgCtx = NSGraphicsContext.currentContext.CGContext;
            if (cgCtx && targetView.layer) {
                [targetView.layer renderInContext:cgCtx];
            } else {
                NSBitmapImageRep *uiRep = [targetView bitmapImageRepForCachingDisplayInRect:b];
                if (uiRep) {
                    [targetView cacheDisplayInRect:b toBitmapImageRep:uiRep];
                    [uiRep drawInRect:b fromRect:NSZeroRect operation:NSCompositingOperationSourceOver fraction:1.0 respectFlipped:NO hints:nil];
                }
            }
        }
        [NSGraphicsContext restoreGraphicsState];
        png = [outRep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
    }
    if (!png.length) return @{@"ok": @NO, @"error": @"Failed to encode surface snapshot"};
    NSError *err = nil;
    if (![png writeToFile:outPath options:NSDataWritingAtomic error:&err]) {
        return @{@"ok": @NO, @"error": err.localizedDescription ?: @"Failed to write PNG"};
    }
    return @{@"ok": @YES, @"path": outPath, @"bytes": @(png.length)};
}

// --- Status & Shutdown ---

- (NSDictionary *)statusDictionary {
    BOOL sharingNoneEnforced =
        (!self.islandPanel || self.islandPanel.sharingType == NSWindowSharingNone)
        && (!self.pointerPanel || self.pointerPanel.sharingType == NSWindowSharingNone)
        && (!self.guidePanel || self.guidePanel.sharingType == NSWindowSharingNone)
        && (!self.dialogPanel || self.dialogPanel.sharingType == NSWindowSharingNone);
    NSMutableDictionary *st = [@{
        @"ok": @YES,
        @"pid": @((int)getpid()),
        @"metal": [[KlausMetalRegistry shared] statusDictionary],
        @"displayLinkRunning": self.displayLinkRunning ? @YES : @NO,
        @"totalRenderedFrames": @(self.totalRenderedFrames),
        @"measuredFps": @(self.measuredFps),
        @"rssBytes": @(CurrentResidentRssBytes()),
        @"physFootprintBytes": @(CurrentPhysFootprintBytes()),
        @"reducedMotion": self.reducedMotion ? @YES : @NO,
        @"theme": self.themePref ?: @"system",
        @"pointerPassthroughCount": @(self.pointerPassthroughCount),
        @"pointerPassthroughActive": (self.pointerPassthroughDepth > 0) ? @YES : @NO,
        @"frontmostBundleId": (NSWorkspace.sharedWorkspace.frontmostApplication.bundleIdentifier ?: @""),
        @"draftText": [self.islandDraftText copy],
        @"backgroundBlurEngine": self.islandBlurEngine ?: @"CABackdropLayer",
        @"isInputFocused": self.islandInputFocused ? @YES : @NO,
        @"canBecomeKeyWindow": (self.islandPanel && self.islandPanel.canBecomeKeyWindow) ? @YES : @NO,
        @"surfaces": @{
            @"companionIsland": self.islandActive ? @YES : @NO,
            @"receiptCard": self.receiptActive ? @YES : @NO,
            @"pointer": self.pointerActive ? @YES : @NO,
            @"guide": self.guideActive ? @YES : @NO,
            @"confirmPill": self.confirmActive ? @YES : @NO,
            @"permissionGuide": self.permActive ? @YES : @NO,
        },
        @"sharingNoneEnforced": sharingNoneEnforced ? @YES : @NO,
    } mutableCopy];
    NSDictionary *bounds = self.islandActive ? [self islandVisibleBoundsTopLeft] : nil;
    if (bounds) st[@"islandBounds"] = bounds;
    return st;
}

- (KlausPointerPassthroughState)beginPointerPassthroughAtX:(double)screenX y:(double)screenY {
    KlausPointerPassthroughState st = { NO, NO, NO, 1.0, NO };
    if (!self.islandActive || !self.islandPanel) return st;
    st.active = YES;
    st.hadIsland = YES;
    self.pointerPassthroughDepth += 1;
    self.pointerPassthroughCount += 1;
    if (self.pointerPassthroughDepth == 1) {
        self.passthroughSavedIgnoresMouse = self.islandPanel.ignoresMouseEvents;
        self.passthroughSavedAlpha = self.islandPanel.alphaValue;
        self.passthroughDimmed = NO;
        self.islandPanel.ignoresMouseEvents = YES;
    }
    st.prevIgnoresMouse = self.passthroughSavedIgnoresMouse;
    st.prevAlpha = self.passthroughSavedAlpha;
    NSRect appKitPt = ScreenRectFromTopLeft(NSMakeRect(screenX, screenY, 1.0, 1.0), nil);
    NSRect visFrame = NSInsetRect(self.islandPanel.frame, kKlausIslandShadowPad - 12.0, kKlausIslandShadowPad - 12.0);
    if (NSPointInRect(appKitPt.origin, visFrame) && !self.passthroughDimmed) {
        self.passthroughDimmed = YES;
        self.islandPanel.alphaValue = 0.15;
    }
    // Synchronously flush window tags to WindowServer before synthetic pointer posting so
    // clicks aimed directly underneath the capsule never hit-test the panel.
    [CATransaction flush];
    if (self.passthroughDimmed) {
        struct timespec ts = {0, 14000000}; // 14 ms WindowServer tag commit settle
        nanosleep(&ts, NULL);
    }
    st.wasDimmed = self.passthroughDimmed;
    return st;
}

- (void)endPointerPassthrough:(KlausPointerPassthroughState)state {
    if (!state.active) return;
    if (self.pointerPassthroughDepth > 0) {
        self.pointerPassthroughDepth -= 1;
    }
    if (self.pointerPassthroughDepth == 0 && self.islandPanel) {
        if (self.passthroughDimmed) {
            // Allow WindowServer HID queue to deliver the just-posted mouseUp to the target
            // window beneath the capsule before restoring hit-testing.
            struct timespec ts = {0, 14000000};
            nanosleep(&ts, NULL);
        }
        if (self.islandActive) {
            self.islandPanel.ignoresMouseEvents = self.passthroughSavedIgnoresMouse;
            if (self.passthroughDimmed) {
                self.islandPanel.alphaValue = self.passthroughSavedAlpha;
            }
            [CATransaction flush];
        }
        self.passthroughDimmed = NO;
    }
}

- (BOOL)handleVirtualKeyCode:(int64_t)keyCode text:(NSString *)text cmd:(BOOL)hasCmd shift:(BOOL)hasShift alt:(BOOL)hasAlt ctrl:(BOOL)hasCtrl isRepeat:(BOOL)isRepeat {
    (void)text; (void)hasCmd; (void)hasShift; (void)hasAlt; (void)hasCtrl;
    if (!self.islandActive) return NO;
    if (keyCode == 53 && !isRepeat) {
        if (self.islandInputFocused) {
            [self resignIslandTextFieldRestoreFocus:YES];
        }
        CFTimeInterval now = CFAbsoluteTimeGetCurrent();
        BOOL doubleEsc = (self.islandLastEscAt > 0.0 && (now - self.islandLastEscAt) <= 0.45);
        self.islandLastEscAt = now;
        EmitOverlayEvent(@{
            @"event": @"overlayAction",
            @"surface": @"companionIsland",
            @"action": doubleEsc ? @"doubleEscape" : @"escape",
        });
        return NO;
    }
    // Inline text entry uses native NSTextField (supporting full CJK/IME composition) when focused.
    // Never swallow keys globally across other applications via CGEventTap (D2-FIX-02).
    return NO;
}

- (void)closeAll {
    @autoreleasepool {
        // Keep persistent NSPanel and WindowServer surfaces alive across task cycles to prevent
        // AppKit/WindowServer per-cycle RSS accumulation; hide via alpha=0 + ignoresMouseEvents.
        [self resignIslandTextFieldRestoreFocus:YES];
        self.receiptDismissGen += 1;
        KlausSetBackdropActive(self.islandBackdropLayer, NO, 0.0);
        if (self.islandPublicGlassView) {
            self.islandPublicGlassView.hidden = YES;
            if ([self.islandPublicGlassView isKindOfClass:NSVisualEffectView.class]) {
                ((NSVisualEffectView *)self.islandPublicGlassView).maskImage = nil;
            }
        }
        self.islandContainer.hidden = YES;
        self.receiptOverlayView.hidden = YES;
        [self.islandHaloView releaseDrawableBacking];
        KlausHideOverlayPanel(self.islandPanel);
        self.islandActive = NO;
        self.islandAnimating = NO;
        self.receiptActive = NO;
        atomic_store(&gIslandVisibleAtomic, NO);
        self.pointerPassthroughDepth = 0;
        self.passthroughDimmed = NO;
        [self.pointerView releaseDrawableBacking];
        KlausHideOverlayPanel(self.pointerPanel);
        self.pointerActive = NO;
        [self.guideInkView.segmentsBuffer setLength:0];
        self.guideInkView.segmentCount = 0;
        if (self.guideInkView.gpuSegmentBuffer) {
            [self.guideInkView.gpuSegmentBuffer setPurgeableState:MTLPurgeableStateEmpty];
            self.guideInkView.gpuSegmentBuffer = nil;
        }
        for (NSView *v in self.guidePlatterViews) v.hidden = YES;
        [self.guideInkView releaseDrawableBacking];
        if (self.guidePanel) {
            [self.guidePanel setFrame:NSMakeRect(0, 0, 1, 1) display:NO];
        }
        KlausHideOverlayPanel(self.guidePanel);
        self.guideActive = NO;
        [self hideConfirmPill];
        [self hidePermissionGuide];
        KlausHideOverlayPanel(self.dialogPanel);
        [self updateDisplayLinkState];
        if (_frameTimer) {
            dispatch_source_cancel(_frameTimer);
            _frameTimer = nil;
            self.displayLinkRunning = NO;
        }
        [CATransaction flush];
        [[KlausMetalRegistry shared] releaseIdlePipelines];
        vm_address_t *zones = NULL;
        unsigned zoneCount = 0;
        if (malloc_get_all_zones(mach_task_self(), NULL, &zones, &zoneCount) == KERN_SUCCESS && zones) {
            for (unsigned i = 0; i < zoneCount; i++) {
                malloc_zone_t *z = (malloc_zone_t *)zones[i];
                if (z) malloc_zone_pressure_relief(z, 0);
            }
        }
        malloc_zone_pressure_relief(NULL, 0);
    }
}

- (void)dodgeTopLeftPoint:(CGPoint)pt {
    if (!self.islandActive || !self.islandPanel || !self.islandPanel.visible) return;
    NSScreen *scr = PrimaryGlobalScreen();
    if (!scr) return;
    NSRect appKitPtRect = ScreenRectFromTopLeft(NSMakeRect(pt.x, pt.y, 1.0, 1.0), nil);
    NSRect hitBox = NSInsetRect(self.islandPanel.frame, -12.0, -12.0);
    if (!NSPointInRect(appKitPtRect.origin, hitBox)) return;
    NSRect wa = scr.visibleFrame;
    CGFloat w = self.islandPanel.frame.size.width;
    CGFloat h = self.islandPanel.frame.size.height;
    CGFloat topY = NSMaxY(wa) - h - 12.0;
    CGFloat rightX = MAX(NSMinX(wa) + 16.0, NSMaxX(wa) - w - 16.0);
    CGFloat leftX = NSMinX(wa) + 16.0;
    CGFloat targetX = (appKitPtRect.origin.x < NSMidX(wa)) ? rightX : leftX;
    NSRect candidate = NSMakeRect(targetX, topY, w, h);
    if (NSPointInRect(appKitPtRect.origin, NSInsetRect(candidate, -12.0, -12.0))) {
        candidate.origin.y = NSMinY(wa) + 20.0;
    }
    [self.islandPanel setFrameOrigin:candidate.origin];
}

- (void)shutdownPanels {
    [[NSWorkspace sharedWorkspace].notificationCenter removeObserver:self];
    [self closeAll];
    if (self.confirmKeyMonitor) {
        [NSEvent removeMonitor:self.confirmKeyMonitor];
        self.confirmKeyMonitor = nil;
    }
    [self.islandHaloView destroyDrawableBacking];
    [self.pointerView destroyDrawableBacking];
    [self.guideInkView destroyDrawableBacking];
    [self.islandPanel close];
    self.islandPanel = nil; self.islandRootView = nil; self.islandShadowLayer = nil; self.islandClipLayer = nil;
    self.islandBackdropLayer = nil; self.islandPublicGlassView = nil; self.islandTintLayer = nil; self.islandBorderLayer = nil; self.islandContainer = nil; self.islandHaloView = nil;
    self.islandTextField = nil; self.previousFocusedApp = nil;
    self.receiptOverlayView = nil;
    [self.pointerPanel close]; self.pointerPanel = nil; self.pointerView = nil;
    [self.guidePanel close]; self.guidePanel = nil; self.guideInkView = nil;
    [self.dialogPanel close]; self.dialogPanel = nil; self.dialogShadowLayer = nil; self.dialogClipLayer = nil; self.dialogBackdropLayer = nil; self.dialogTintLayer = nil; self.confirmContainer = nil; self.confirmRingLayer = nil; self.permContainer = nil;
}
@end

// ---------------------------------------------------------------------------
// Public C entry points called by klaus-computer-use-helper.m
// ---------------------------------------------------------------------------

void KlausOverlaySetEventEmitter(KlausOverlayEventEmitter _Nullable emitter) {
    gOverlayEventEmitter = [emitter copy];
}

BOOL KlausOverlayHandlesMethod(NSString *method) {
    static NSSet<NSString *> *methods = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        methods = [NSSet setWithArray:@[
            @"overlayStatus",
            @"overlayCompanionIsland",
            @"overlayReceiptCard",
            @"overlayPointer",
            @"overlayGuide",
            @"overlayConfirmPill",
            @"overlayPermissionGuide",
            @"overlaySnapshot",
            @"overlayCloseAll",
        ]];
    });
    return [methods containsObject:method];
}

NSDictionary *KlausOverlayHandleRpc(NSString *method, NSDictionary *args) {
    __block NSDictionary *result = nil;
    void (^work)(void) = ^{
        @autoreleasepool {
        KlausOverlayManager *mgr = [KlausOverlayManager shared];
        if ([method isEqualToString:@"overlayStatus"]) {
            result = [mgr statusDictionary];
        } else if ([method isEqualToString:@"overlayCompanionIsland"]) {
            result = [mgr handleCompanionIsland:args];
        } else if ([method isEqualToString:@"overlayReceiptCard"]) {
            result = [mgr handleReceiptCard:args];
        } else if ([method isEqualToString:@"overlayPointer"]) {
            result = [mgr handlePointer:args];
        } else if ([method isEqualToString:@"overlayGuide"]) {
            result = [mgr handleGuide:args];
        } else if ([method isEqualToString:@"overlayConfirmPill"]) {
            result = [mgr handleConfirmPill:args];
        } else if ([method isEqualToString:@"overlayPermissionGuide"]) {
            result = [mgr handlePermissionGuide:args];
        } else if ([method isEqualToString:@"overlaySnapshot"]) {
            result = [mgr handleSnapshot:args];
        } else if ([method isEqualToString:@"overlayCloseAll"]) {
            [mgr closeAll];
            result = @{@"ok": @YES, @"closed": @YES};
        } else {
            result = @{@"ok": @NO, @"error": @"Unknown overlay method"};
        }
        }
    };
    if ([NSThread isMainThread]) {
        work();
    } else {
        dispatch_sync(dispatch_get_main_queue(), work);
    }
    return result ?: @{@"ok": @NO, @"error": @"Overlay dispatch failed"};
}

void KlausOverlayDodgePoint(double screenX, double screenY) {
    void (^work)(void) = ^{
        [[KlausOverlayManager shared] dodgeTopLeftPoint:CGPointMake(screenX, screenY)];
    };
    if ([NSThread isMainThread]) work();
    else dispatch_sync(dispatch_get_main_queue(), work);
}

KlausPointerPassthroughState KlausOverlayBeginPointerPassthrough(double screenX, double screenY) {
    if (!atomic_load(&gIslandVisibleAtomic)) {
        KlausPointerPassthroughState empty = { NO, NO, NO, 1.0, NO };
        return empty;
    }
    __block KlausPointerPassthroughState st = { NO, NO, NO, 1.0, NO };
    void (^work)(void) = ^{
        st = [[KlausOverlayManager shared] beginPointerPassthroughAtX:screenX y:screenY];
    };
    if ([NSThread isMainThread]) work();
    else dispatch_sync(dispatch_get_main_queue(), work);
    return st;
}

void KlausOverlayEndPointerPassthrough(KlausPointerPassthroughState state) {
    if (!state.active) return;
    void (^work)(void) = ^{
        [[KlausOverlayManager shared] endPointerPassthrough:state];
    };
    if ([NSThread isMainThread]) work();
    else dispatch_sync(dispatch_get_main_queue(), work);
}

BOOL KlausOverlayHandleVirtualKeyEvent(int64_t keyCode, NSString *text, BOOL hasCmd, BOOL hasShift, BOOL hasAlt, BOOL hasCtrl, BOOL isRepeat) {
    if (!atomic_load(&gIslandVisibleAtomic)) return NO;
    __block BOOL consumed = NO;
    void (^work)(void) = ^{
        consumed = [[KlausOverlayManager shared] handleVirtualKeyCode:keyCode text:text cmd:hasCmd shift:hasShift alt:hasAlt ctrl:hasCtrl isRepeat:isRepeat];
    };
    if ([NSThread isMainThread]) work();
    else dispatch_sync(dispatch_get_main_queue(), work);
    return consumed;
}

BOOL KlausOverlayIsIslandVisible(void) {
    return atomic_load(&gIslandVisibleAtomic);
}

BOOL KlausOverlayIsInputFocused(void) {
    return atomic_load(&gIslandInputFocusedAtomic);
}

void KlausOverlayShutdown(void) {
    if ([NSThread isMainThread]) {
        [[KlausOverlayManager shared] shutdownPanels];
    } else {
        dispatch_sync(dispatch_get_main_queue(), ^{
            [[KlausOverlayManager shared] shutdownPanels];
        });
    }
}
