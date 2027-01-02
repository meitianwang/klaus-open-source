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
    NSString *clean = [[hex stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]] lowercaseString];
    if (![clean hasPrefix:@"#"]) {
        static NSDictionary<NSString *, NSString *> *named = nil;
        static dispatch_once_t once;
        dispatch_once(&once, ^{
            named = @{
                @"red": @"ff3b30", @"orange": @"ff9500", @"yellow": @"ffcc00",
                @"green": @"34c759", @"mint": @"00c7be", @"teal": @"30b0c7",
                @"cyan": @"32ade6", @"sky": @"38bdf8", @"blue": @"007aff",
                @"indigo": @"5856d6", @"purple": @"af52de", @"violet": @"8b5cf6",
                @"magenta": @"ff2d55", @"pink": @"ff2d55", @"brown": @"a2845e",
                @"white": @"ffffff", @"black": @"000000", @"gray": @"8e8e93",
                @"grey": @"8e8e93", @"silver": @"c7c7cc", @"gold": @"ffd60a",
            };
        });
        NSString *mapped = named[clean];
        if (!mapped) return fallback;
        clean = mapped;
    } else {
        clean = [clean substringFromIndex:1];
    }
    if (clean.length == 3 || clean.length == 4) {
        NSMutableString *expanded = [NSMutableString stringWithCapacity:clean.length * 2];
        for (NSUInteger i = 0; i < clean.length; i++) {
            unichar c = [clean characterAtIndex:i];
            [expanded appendFormat:@"%C%C", c, c];
        }
        clean = expanded;
    }
    unsigned int val = 0;
    if (clean.length == 6 && [[NSScanner scannerWithString:clean] scanHexInt:&val]) {
        return simd_make_float4(
            ((val >> 16) & 0xFF) / 255.0f,
            ((val >> 8) & 0xFF) / 255.0f,
            (val & 0xFF) / 255.0f,
            1.0f
        );
    }
    if (clean.length == 8 && [[NSScanner scannerWithString:clean] scanHexInt:&val]) {
        return simd_make_float4(
            ((val >> 24) & 0xFF) / 255.0f,
            ((val >> 16) & 0xFF) / 255.0f,
            ((val >> 8) & 0xFF) / 255.0f,
            (val & 0xFF) / 255.0f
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

static CGRect TopLeftScreenBoundsContainingPoint(CGFloat x, CGFloat y) {
    NSScreen *primary = PrimaryGlobalScreen();
    CGFloat primaryMaxY = primary ? NSMaxY(primary.frame) : 900.0;
    NSPoint cocoaPt = NSMakePoint(x, primaryMaxY - y);
    for (NSScreen *scr in NSScreen.screens) {
        NSRect vf = scr.visibleFrame;
        NSRect full = scr.frame;
        if (NSPointInRect(cocoaPt, full)) {
            CGFloat topY = primaryMaxY - NSMaxY(vf);
            return CGRectMake(NSMinX(vf), topY, NSWidth(vf), NSHeight(vf));
        }
    }
    if (primary) {
        NSRect vf = primary.visibleFrame;
        return CGRectMake(NSMinX(vf), primaryMaxY - NSMaxY(vf), NSWidth(vf), NSHeight(vf));
    }
    return CGRectMake(0.0, 0.0, 1440.0, 900.0);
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

static CGRect TopLeftRectFromScreenRect(NSRect cocoaRect) {
    NSScreen *primary = PrimaryGlobalScreen();
    CGFloat maxY = primary ? NSMaxY(primary.frame) : 900.0;
    return CGRectMake(cocoaRect.origin.x, maxY - cocoaRect.origin.y - cocoaRect.size.height, cocoaRect.size.width, cocoaRect.size.height);
}

static CGPoint TopLeftPointFromScreenPoint(NSPoint cocoaPt) {
    NSScreen *primary = PrimaryGlobalScreen();
    CGFloat maxY = primary ? NSMaxY(primary.frame) : 900.0;
    return CGPointMake(cocoaPt.x, maxY - cocoaPt.y);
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
@property(nonatomic, strong, nullable) id<MTLRenderPipelineState> inkErasePipeline;
@property(nonatomic, strong, nullable) id<MTLRenderPipelineState> receiptCardPipeline;
@property(nonatomic, copy, nullable) NSString *compileError;
@property(nonatomic, assign) BOOL ready;
@property(nonatomic, assign) BOOL pipelinesValidated;
+ (instancetype)shared;
- (BOOL)ensurePipelines;
- (void)releaseIdlePipelines;
- (NSDictionary *)statusDictionary;
@end

// Overlay creation and drawing are confined to the main thread.
static KlausMetalRegistry *loadedMetal;

@implementation KlausMetalRegistry
+ (instancetype)shared {
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        loadedMetal = [[KlausMetalRegistry alloc] init];
    });
    return loadedMetal;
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
    if ([fName isEqualToString:@"inkEraseFragment"]) {
        desc.colorAttachments[0].sourceRGBBlendFactor = MTLBlendFactorZero;
        desc.colorAttachments[0].sourceAlphaBlendFactor = MTLBlendFactorZero;
    }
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
    if (![self buildAllPipelines]) {
        return self;
    }
    self.pipelinesValidated = YES;
    self.ready = YES;
    return self;
}

- (BOOL)buildAllPipelines {
    if (!self.device) return NO;
    if (self.queue && self.haloPipeline && self.motionBlurPipeline && self.inkTrailPipeline && self.inkErasePipeline && self.receiptCardPipeline) {
        return YES;
    }
    @autoreleasepool {
        // Overlay encoding is serial and completes before the surface is reused.
        if (!self.queue) self.queue = [self.device newCommandQueueWithMaxCommandBufferCount:2];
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
        self.inkErasePipeline = [self buildPipelineWithVertex:@"inkTrailVertex" fragment:@"inkEraseFragment" error:&err];
        if (!self.inkTrailPipeline || !self.inkErasePipeline) { self.compileError = err.localizedDescription; self.library = nil; return NO; }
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
        self.inkErasePipeline = nil;
        self.receiptCardPipeline = nil;
        self.library = nil;
        // Reuse the bounded queue across quick hide/show cycles. No command
        // buffers remain outstanding when a single-surface draw returns.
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
            if (cmd.status != MTLCommandBufferStatusCompleted) return;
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

// The receipt labels are decorative. Let the Metal view underneath handle the
// entire card, including clicks directly on either label.
@interface KlausReceiptLabels : NSView
@end

@implementation KlausReceiptLabels
- (NSView *)hitTest:(NSPoint)point { (void)point; return nil; }
@end

// A glass header is just a 116-point strip. Until a guide, receipt or other
// GPU surface needs Metal, draw its small premultiplied BGRA image directly
// into the same IOSurface. Both paths share timing, colors and spectrum data.
static float StripCoverage(float distance, float start, float end) {
    float t = fminf(1, fmaxf(0, (distance - start) / (end - start)));
    return 1 - t*t*(3 - 2*t);
}

static BOOL DrawHeaderStrip(IOSurfaceRef surface, const KlausHaloUniforms *u) {
    const int w = (int)IOSurfaceGetWidth(surface), h = (int)IOSurfaceGetHeight(surface);
    const float mid = h * .5f;
    float pulse = u->reducedMotion ? 1 : 1 + .14f * sinf(u->time * 4.5f) * (.35f + u->audioLevel);
    float radius = 8 * pulse;
    simd_float3 primary = u->primaryColor.bgr, accent = u->accentColor.bgr;
    simd_float3 glow = simd_mix(primary, accent, .35f), wave = simd_mix(primary, accent, .45f);
    if (IOSurfaceLock(surface, 0, NULL) != kIOReturnSuccess) return NO;
    for (int y = 0; y < h; ++y) {
        simd_uchar4 *row = (simd_uchar4 *)((uint8_t *)IOSurfaceGetBaseAddress(surface) + y * IOSurfaceGetBytesPerRow(surface));
        float dy = fabsf(y + .5f - mid);
        for (int x = 0; x < w; ++x) {
            float px = x + .5f, dx = px - 24;
            float distance = sqrtf(dx*dx + dy*dy);
            float corner = u->cornerRadius;
            float cx = fmaxf(0, corner + 1 - fminf(px, w-px));
            float cy = fmaxf(0, corner + 1 - mid + dy);
            float edge = StripCoverage(sqrtf(cx*cx + cy*cy) - corner, -1.5f, 1.5f);
            float ink = 0;
            if (u->submitPulse > .005f && u->submitPulse < .995f) {
                ink = expf(-fabsf(distance - u->submitPulse * 120) * .045f) * (1-u->submitPulse) * .48f * edge;
            }
            float halo = expf(-fmaxf(0, distance-radius) * .24f) * (.42f + .34f*u->audioLevel);
            float core = StripCoverage(distance, radius-1.5f, radius+1);
            simd_float3 color = simd_mix(simd_mix(primary, accent, .4f)*ink, glow, halo);
            color = simd_mix(color, primary, core);
            float alpha = fminf(.98f, (ink + halo*edge)*.55f + core*.96f);
            if (px >= 42 && px < w-8) {
                float slot = 12*(px-42)/(w-50);
                float amp = fminf(1, fmaxf(.14f, u->bars[(int)slot]));
                float barHeight = 2.5f + (mid*.5f-2.5f)*amp;
                float bar = .90f * StripCoverage(fabsf(slot-floorf(slot)-.5f)-.22f, -.04f, .06f)
                                 * StripCoverage(dy-barHeight, -.5f, 1);
                color = simd_mix(color, wave, bar);
                alpha = fminf(.98f, alpha + bar*.92f);
            }
            row[x] = __builtin_convertvector(simd_make_float4(color*alpha, alpha)*255 + .5f, simd_uchar4);
        }
    }
    return IOSurfaceUnlock(surface, 0, NULL) == kIOReturnSuccess;
}

@implementation KlausHaloView
- (KlausHaloUniforms)headerUniforms {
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
    return u;
}

- (void)drawNow {
    if (self.receiptMode || !self.glassBackdrop || self.bounds.size.width != 116) {
        [super drawNow];
        return;
    }
    NSUInteger h = (NSUInteger)self.bounds.size.height;
    if (!h) return;
    if (!_singleSurface || _singleH != h || _singleW != 116) {
        [self destroyDrawableBacking];
        _singleSurface = IOSurfaceCreate((__bridge CFDictionaryRef)@{
            (__bridge NSString *)kIOSurfaceWidth: @116,
            (__bridge NSString *)kIOSurfaceHeight: @(h),
            (__bridge NSString *)kIOSurfaceBytesPerElement: @4,
            (__bridge NSString *)kIOSurfacePixelFormat: @(kCVPixelFormatType_32BGRA),
        });
        if (!_singleSurface) { [super drawNow]; return; }
        _singleW = 116;
        _singleH = h;
    }
    KlausHaloUniforms u = [self headerUniforms];
    if (!DrawHeaderStrip(_singleSurface, &u)) { [super drawNow]; return; }
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    self.layer.contentsScale = 1;
    self.layer.contents = nil;
    self.layer.contents = (__bridge id)_singleSurface;
    [CATransaction commit];
    self.framesRendered += 1;
}
- (instancetype)initWithFrame:(NSRect)frameRect {
    return [super initWithFrame:frameRect singleSurface:YES];
}
- (BOOL)acceptsFirstMouse:(NSEvent *)event {
    return self.receiptMode || [super acceptsFirstMouse:event];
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
    KlausHaloUniforms u = [self headerUniforms];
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
@property(nonatomic, assign) BOOL encoded;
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
    self.encoded = NO;
    if (!reg.inkTrailPipeline || !reg.inkErasePipeline) return;
    KlausInkUniforms u;
    memset(&u, 0, sizeof(u));
    u.resolution = simd_make_float2((float)self.bounds.size.width, (float)self.bounds.size.height);
    u.time = self.timeSec;
    NSUInteger count = self.segmentCount;
    u.segmentCount = (float)count;
    u.reducedMotion = self.reducedMotion ? 1.0f : 0.0f;
    u.darkTheme = self.darkTheme ? 1.0f : 0.0f;

    // 0x100b288c4 / 0x100b29914: keep all committed geometry, in layer order.
    if (count > reg.device.maxBufferLength / sizeof(KlausInkSegmentGPU)) return;
    NSUInteger bytes = count * sizeof(KlausInkSegmentGPU);
    if (bytes != self.segmentsBuffer.length) return;
    if (bytes > self.gpuSegmentBuffer.length) {
        self.gpuSegmentBuffer = [reg.device newBufferWithLength:bytes options:MTLResourceStorageModeShared];
        if (!self.gpuSegmentBuffer) return;
    }
    if (bytes) memcpy(self.gpuSegmentBuffer.contents, self.segmentsBuffer.bytes, bytes);

    MTLRenderPassDescriptor *rpd = [MTLRenderPassDescriptor renderPassDescriptor];
    rpd.colorAttachments[0].texture = texture;
    rpd.colorAttachments[0].loadAction = MTLLoadActionClear;
    rpd.colorAttachments[0].storeAction = MTLStoreActionStore;
    rpd.colorAttachments[0].clearColor = MTLClearColorMake(0, 0, 0, 0);
    id<MTLRenderCommandEncoder> enc = [cmd renderCommandEncoderWithDescriptor:rpd];
    if (!enc) return;
    if (count > 0) {
        [enc setVertexBytes:&u length:sizeof(u) atIndex:0];
        [enc setVertexBuffer:self.gpuSegmentBuffer offset:0 atIndex:1];
        [enc setFragmentBytes:&u length:sizeof(u) atIndex:0];
        [enc setFragmentBuffer:self.gpuSegmentBuffer offset:0 atIndex:1];
        const KlausInkSegmentGPU *segments = self.segmentsBuffer.bytes;
        for (NSUInteger i = 0; i < count;) {
            BOOL erase = segments[i].kind >= 4.0f;
            NSUInteger end = i + 1;
            while (end < count && (segments[end].kind >= 4.0f) == erase) end++;
            [enc setRenderPipelineState:erase ? reg.inkErasePipeline : reg.inkTrailPipeline];
            [enc drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:6 instanceCount:end-i baseInstance:i];
            i = end;
        }
    }
    [enc endEncoding];
    self.encoded = YES;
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
        font = [NSFont fontWithName:@"PingFangSC-Medium" size:13.0]
            ?: [NSFont systemFontOfSize:13.0 weight:NSFontWeightMedium];
    });
    return font;
}

static NSFont *KlausBodyFont(void) {
    static NSFont *font = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        font = [NSFont fontWithName:@"PingFangSC-Medium" size:12.0]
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

static NSAttributedString *KlausBuildPlatterAttributedString(
    NSString *rawText,
    NSFont *font,
    NSColor * _Nullable textColor,
    CGFloat lineSpacing,
    NSShadow * _Nullable textShadow
) {
    NSString *safeText = rawText ?: @"";
    NSMutableParagraphStyle *para = [[NSMutableParagraphStyle alloc] init];
    para.lineBreakMode = NSLineBreakByWordWrapping;
    para.lineSpacing = lineSpacing;
    NSMutableDictionary *baseAttrs = [NSMutableDictionary dictionaryWithObjectsAndKeys:
        font, NSFontAttributeName,
        para, NSParagraphStyleAttributeName,
        nil];
    if (textColor) baseAttrs[NSForegroundColorAttributeName] = textColor;
    if (textShadow) baseAttrs[NSShadowAttributeName] = textShadow;

    if ([safeText rangeOfString:@"[[sf:"].location == NSNotFound) {
        return [[NSAttributedString alloc] initWithString:safeText attributes:baseAttrs];
    }

    static NSRegularExpression *sfRegex = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        sfRegex = [NSRegularExpression regularExpressionWithPattern:@"\\[\\[sf:([A-Za-z0-9._\\-]+)\\]\\]" options:0 error:nil];
    });
    if (!sfRegex) {
        return [[NSAttributedString alloc] initWithString:safeText attributes:baseAttrs];
    }

    NSMutableAttributedString *out = [[NSMutableAttributedString alloc] init];
    NSArray<NSTextCheckingResult *> *matches = [sfRegex matchesInString:safeText options:0 range:NSMakeRange(0, safeText.length)];
    NSUInteger cursor = 0;
    for (NSTextCheckingResult *m in matches) {
        if (m.range.location > cursor) {
            NSString *chunk = [safeText substringWithRange:NSMakeRange(cursor, m.range.location - cursor)];
            [out appendAttributedString:[[NSAttributedString alloc] initWithString:chunk attributes:baseAttrs]];
        }
        NSString *symName = [safeText substringWithRange:[m rangeAtIndex:1]];
        NSImage *symImg = [NSImage imageWithSystemSymbolName:symName accessibilityDescription:symName];
        if (symImg) {
            NSImageSymbolConfiguration *cfg = [NSImageSymbolConfiguration configurationWithPointSize:font.pointSize weight:NSFontWeightRegular];
            if (textColor) {
                NSImageSymbolConfiguration *palCfg = [NSImageSymbolConfiguration configurationWithPaletteColors:@[textColor]];
                cfg = [cfg configurationByApplyingConfiguration:palCfg] ?: cfg;
            }
            NSImage *configured = [symImg imageWithSymbolConfiguration:cfg] ?: symImg;
            NSSize sz = configured.size;
            if (sz.width <= 0 || sz.height <= 0) sz = NSMakeSize(font.pointSize, font.pointSize);
            NSTextAttachment *att = [[NSTextAttachment alloc] init];
            att.image = configured;
            att.bounds = NSMakeRect(0.0, round(font.descender * 0.55), sz.width, sz.height);
            NSMutableAttributedString *attStr = [[NSAttributedString attributedStringWithAttachment:att] mutableCopy];
            [attStr addAttributes:baseAttrs range:NSMakeRange(0, attStr.length)];
            [out appendAttributedString:attStr];
        } else {
            NSString *rawToken = [safeText substringWithRange:m.range];
            [out appendAttributedString:[[NSAttributedString alloc] initWithString:rawToken attributes:baseAttrs]];
        }
        cursor = NSMaxRange(m.range);
    }
    if (cursor < safeText.length) {
        NSString *tail = [safeText substringFromIndex:cursor];
        [out appendAttributedString:[[NSAttributedString alloc] initWithString:tail attributes:baseAttrs]];
    }
    return out;
}

@interface KlausVibrantContentView : NSView
@end

@implementation KlausVibrantContentView
- (BOOL)isFlipped { return YES; }
- (BOOL)isOpaque { return NO; }
- (BOOL)allowsVibrancy { return YES; }
@end

@interface KlausAttributedTextView : NSView
@property(nonatomic, copy, nullable) NSAttributedString *attributedText;
@property(nonatomic, assign) BOOL vibrantContent;
@end

@implementation KlausAttributedTextView
- (BOOL)isFlipped { return YES; }
- (BOOL)isOpaque { return NO; }
- (BOOL)allowsVibrancy { return self.vibrantContent; }
- (instancetype)initWithFrame:(NSRect)frameRect {
    self = [super initWithFrame:frameRect];
    if (self) {
        self.wantsLayer = YES;
        self.layerContentsRedrawPolicy = NSViewLayerContentsRedrawOnSetNeedsDisplay;
        self.layer.backgroundColor = [NSColor clearColor].CGColor;
        _vibrantContent = YES;
    }
    return self;
}
- (void)viewDidChangeEffectiveAppearance {
    [super viewDidChangeEffectiveAppearance];
    [self setNeedsDisplay:YES];
}
- (void)setAttributedText:(NSAttributedString *)attributedText {
    _attributedText = [attributedText copy];
    [self setNeedsDisplay:YES];
}
- (void)drawRect:(NSRect)dirtyRect {
    (void)dirtyRect;
    if (_attributedText.length > 0) {
        NSAppearance *eff = self.effectiveAppearance;
        if (eff) {
            [eff performAsCurrentDrawingAppearance:^{
                [_attributedText drawWithRect:self.bounds
                                      options:(NSStringDrawingUsesLineFragmentOrigin | NSStringDrawingUsesFontLeading)];
            }];
        } else {
            [_attributedText drawWithRect:self.bounds
                                  options:(NSStringDrawingUsesLineFragmentOrigin | NSStringDrawingUsesFontLeading)];
        }
    }
}
@end

static const CGFloat kKlausPlatterCornerRadius = 16.0;
static const CGFloat kKlausCloseButtonDiameter = 20.0;
static const CGFloat kKlausCloseSymbolPointSize = 10.0;
static const NSTimeInterval kKlausCloseHoverExitDelaySec = 1.0;
static const NSTimeInterval kKlausPlatterSpringDurationSec = 0.32;
static const NSTimeInterval kKlausDismissFadeDurationSec = 0.20;
static const NSTimeInterval kKlausWindowChangeFadeDurationSec = 0.50;
static const NSTimeInterval kKlausWindowTrackIntervalSec = 0.064;
static const CGFloat kKlausWindowMoveResizeThresholdPt = 24.0;
static const CGFloat kKlausIslandPlatterMinGapPt = 12.0;

static NSFont *KlausResolvePlatterFont(NSDictionary *item, NSString * _Nullable * _Nullable outCanonicalStyle) {
    NSString *rawStyle = [item[@"textStyle"] isKindOfClass:NSString.class] ? [item[@"textStyle"] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]] : @"";
    NSString *lower = rawStyle.lowercaseString;
    BOOL emphasized = [item[@"emphasized"] boolValue];
    NSString *fontFamily = [item[@"fontFamily"] isKindOfClass:NSString.class]
        ? [item[@"fontFamily"] stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]]
        : @"";
    BOOL hasExplicitFont = [item[@"fontSize"] isKindOfClass:NSNumber.class] && [item[@"fontSize"] doubleValue] > 0.0;

    NSFontTextStyle nsStyle = nil;
    NSString *canonical = nil;
    NSFontWeight emphWeight = NSFontWeightSemibold;
    BOOL baseIsMedium = NO;

    if ([lower isEqualToString:@"largetitle"] || [lower isEqualToString:@"large_title"] || [lower isEqualToString:@"large-title"]) {
        nsStyle = NSFontTextStyleLargeTitle; canonical = @"largeTitle"; emphWeight = NSFontWeightBold;
    } else if ([lower isEqualToString:@"title1"] || [lower isEqualToString:@"title_1"] || [lower isEqualToString:@"title-1"]) {
        nsStyle = NSFontTextStyleTitle1; canonical = @"title1"; emphWeight = NSFontWeightBold;
    } else if ([lower isEqualToString:@"title2"] || [lower isEqualToString:@"title_2"] || [lower isEqualToString:@"title-2"]) {
        nsStyle = NSFontTextStyleTitle2; canonical = @"title2"; emphWeight = NSFontWeightBold;
    } else if ([lower isEqualToString:@"title3"] || [lower isEqualToString:@"title_3"] || [lower isEqualToString:@"title-3"]) {
        nsStyle = NSFontTextStyleTitle3; canonical = @"title3"; emphWeight = NSFontWeightSemibold;
    } else if ([lower isEqualToString:@"headline"]) {
        nsStyle = NSFontTextStyleHeadline; canonical = @"headline"; emphWeight = NSFontWeightHeavy;
    } else if ([lower isEqualToString:@"body"]) {
        nsStyle = NSFontTextStyleBody; canonical = @"body"; emphWeight = NSFontWeightSemibold;
    } else if ([lower isEqualToString:@"callout"]) {
        nsStyle = NSFontTextStyleCallout; canonical = @"callout"; emphWeight = NSFontWeightSemibold;
    } else if ([lower isEqualToString:@"subheadline"] || [lower isEqualToString:@"sub_headline"] || [lower isEqualToString:@"sub-headline"]) {
        nsStyle = NSFontTextStyleSubheadline; canonical = @"subheadline"; emphWeight = NSFontWeightSemibold;
    } else if ([lower isEqualToString:@"footnote"]) {
        nsStyle = NSFontTextStyleFootnote; canonical = @"footnote"; emphWeight = NSFontWeightSemibold;
    } else if ([lower isEqualToString:@"caption1"] || [lower isEqualToString:@"caption_1"] || [lower isEqualToString:@"caption-1"]) {
        nsStyle = NSFontTextStyleCaption1; canonical = @"caption1"; emphWeight = NSFontWeightMedium;
    } else if ([lower isEqualToString:@"caption2"] || [lower isEqualToString:@"caption_2"] || [lower isEqualToString:@"caption-2"]) {
        nsStyle = NSFontTextStyleCaption2; canonical = @"caption2"; emphWeight = NSFontWeightSemibold; baseIsMedium = YES;
    }

    if (outCanonicalStyle) *outCanonicalStyle = canonical ?: @"";

    NSFont *resolved = nil;
    if (hasExplicitFont) {
        CGFloat clampedSize = fmax(9.0, fmin(64.0, [item[@"fontSize"] doubleValue]));
        resolved = [NSFont systemFontOfSize:clampedSize weight:(emphasized ? NSFontWeightSemibold : NSFontWeightMedium)];
    } else if (nsStyle != nil) {
        NSFont *pref = [NSFont preferredFontForTextStyle:nsStyle options:@{}];
        CGFloat pt = pref ? pref.pointSize : 13.0;
        if (emphasized) {
            resolved = [NSFont systemFontOfSize:pt weight:emphWeight];
        } else if (baseIsMedium) {
            resolved = [NSFont systemFontOfSize:pt weight:NSFontWeightMedium];
        } else {
            resolved = pref ?: [NSFont systemFontOfSize:pt weight:NSFontWeightRegular];
        }
    } else {
        NSFont *bodyFont = [NSFont preferredFontForTextStyle:NSFontTextStyleBody options:@{}];
        CGFloat bodySize = bodyFont ? bodyFont.pointSize : 13.0;
        resolved = [NSFont systemFontOfSize:bodySize weight:(emphasized ? NSFontWeightSemibold : NSFontWeightMedium)];
    }

    if (fontFamily.length > 0) {
        NSFont *custom = [NSFont fontWithName:fontFamily size:resolved.pointSize];
        if (!custom) {
            custom = [[NSFontManager sharedFontManager] fontWithFamily:fontFamily
                                                                traits:(emphasized ? NSBoldFontMask : 0)
                                                                weight:(emphasized ? 9 : 5)
                                                                  size:resolved.pointSize];
        }
        if (custom) resolved = custom;
    }
    return resolved;
}

@interface KlausPlatterCloseButton : NSView
@property(nonatomic, copy, nullable) void (^onPress)(void);
@property(nonatomic, assign) BOOL darkTheme;
@property(nonatomic, assign) BOOL usesGlassEffect;
@property(nonatomic, strong, nullable) NSView *glassView;
@property(nonatomic, strong, nullable) NSImageView *symbolView;
@property(nonatomic, strong, nullable) CALayer *discLayer;
@property(nonatomic, strong, nullable) CAShapeLayer *crossLayer;
- (void)applyDarkTheme:(BOOL)dark;
- (void)renderOffscreenSnapshotInContext:(CGContextRef)cgCtx;
@end

@implementation KlausPlatterCloseButton
- (instancetype)initWithFrame:(NSRect)frameRect {
    self = [super initWithFrame:frameRect];
    if (!self) return nil;
    self.wantsLayer = YES;
    self.layer.masksToBounds = NO;
    CGFloat d = NSWidth(frameRect) > 0 ? NSWidth(frameRect) : kKlausCloseButtonDiameter;
    CGFloat radius = d * 0.5;
    Class glassCls = NSClassFromString(@"NSGlassEffectView");
    if (glassCls) {
        NSView *gv = [[glassCls alloc] initWithFrame:self.bounds];
        gv.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        @try {
            if ([gv respondsToSelector:@selector(setStyle:)]) {
                [gv setValue:@(0) forKey:@"style"];
            }
            if ([gv respondsToSelector:@selector(setCornerRadius:)]) {
                [gv setValue:@(radius) forKey:@"cornerRadius"];
            }
            if ([gv respondsToSelector:NSSelectorFromString(@"set_interactionState:")]) {
                [gv setValue:@(1) forKey:@"_interactionState"];
            } else if ([gv respondsToSelector:@selector(setEffectIsInteractive:)]) {
                [gv setValue:@YES forKey:@"effectIsInteractive"];
            }
        } @catch (NSException *ex) { (void)ex; }
        [self addSubview:gv];
        self.glassView = gv;
        self.usesGlassEffect = YES;
    } else {
        CALayer *disc = [CALayer layer];
        disc.frame = self.bounds;
        disc.cornerRadius = radius;
        disc.cornerCurve = kCACornerCurveCircular;
        disc.borderWidth = 0.75;
        [self.layer addSublayer:disc];
        self.discLayer = disc;
        self.usesGlassEffect = NO;
    }

    NSImage *xmarkImg = nil;
    if (@available(macOS 11.0, *)) {
        NSImage *rawImg = [NSImage imageWithSystemSymbolName:@"xmark" accessibilityDescription:nil];
        if (rawImg) {
            NSImageSymbolConfiguration *cfg = [NSImageSymbolConfiguration configurationWithPointSize:kKlausCloseSymbolPointSize
                                                                                              weight:NSFontWeightSemibold];
            xmarkImg = [rawImg imageWithSymbolConfiguration:cfg] ?: rawImg;
            [xmarkImg setTemplate:YES];
        }
    }
    if (xmarkImg) {
        NSImageView *iv = [NSImageView imageViewWithImage:xmarkImg];
        iv.frame = self.bounds;
        iv.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        iv.imageScaling = NSImageScaleProportionallyDown;
        iv.imageAlignment = NSImageAlignCenter;
        if (self.glassView) {
            [self addSubview:iv positioned:NSWindowAbove relativeTo:self.glassView];
        } else {
            [self addSubview:iv];
        }
        self.symbolView = iv;
    } else {
        CAShapeLayer *cross = [CAShapeLayer layer];
        cross.frame = self.bounds;
        CGMutablePathRef p = CGPathCreateMutable();
        CGFloat c = d * 0.5;
        CGFloat arm = 3.6;
        CGPathMoveToPoint(p, NULL, c - arm, c - arm);
        CGPathAddLineToPoint(p, NULL, c + arm, c + arm);
        CGPathMoveToPoint(p, NULL, c - arm, c + arm);
        CGPathAddLineToPoint(p, NULL, c + arm, c - arm);
        cross.path = p;
        CGPathRelease(p);
        cross.lineWidth = 1.6;
        cross.lineCap = kCALineCapRound;
        cross.fillColor = [NSColor clearColor].CGColor;
        [self.layer addSublayer:cross];
        self.crossLayer = cross;
    }
    [self applyDarkTheme:NO];
    return self;
}
- (void)applyDarkTheme:(BOOL)dark {
    self.darkTheme = dark;
    if (self.discLayer) {
        self.discLayer.backgroundColor = (dark
            ? [NSColor colorWithWhite:0.18 alpha:0.86]
            : [NSColor colorWithWhite:0.96 alpha:0.88]).CGColor;
        self.discLayer.borderColor = (dark
            ? [NSColor colorWithWhite:1.0 alpha:0.22]
            : [NSColor colorWithWhite:0.0 alpha:0.12]).CGColor;
    }
    NSColor *fg = dark
        ? [NSColor colorWithWhite:0.95 alpha:0.92]
        : [NSColor colorWithWhite:0.16 alpha:0.86];
    if (self.symbolView) {
        self.symbolView.contentTintColor = fg;
    }
    if (self.crossLayer) {
        self.crossLayer.strokeColor = fg.CGColor;
    }
}
- (void)renderOffscreenSnapshotInContext:(CGContextRef)cgCtx {
    if (!cgCtx || self.hidden || self.alphaValue <= 0.01) return;
    CGContextSaveGState(cgCtx);
    CGContextSetAlpha(cgCtx, self.alphaValue);
    CGRect b = NSRectToCGRect(self.bounds);
    CGFloat r = CGRectGetWidth(b) * 0.5;
    CGPathRef pill = CGPathCreateWithRoundedRect(b, r, r, NULL);
    NSColor *fill = self.darkTheme
        ? [NSColor colorWithSRGBRed:0.16 green:0.18 blue:0.22 alpha:0.84]
        : [NSColor colorWithSRGBRed:0.97 green:0.98 blue:1.0 alpha:0.88];
    NSColor *border = self.darkTheme
        ? [NSColor colorWithWhite:1.0 alpha:0.26]
        : [NSColor colorWithWhite:0.0 alpha:0.15];
    CGContextAddPath(cgCtx, pill);
    CGContextSetFillColorWithColor(cgCtx, fill.CGColor);
    CGContextFillPath(cgCtx);
    CGContextAddPath(cgCtx, pill);
    CGContextSetStrokeColorWithColor(cgCtx, border.CGColor);
    CGContextSetLineWidth(cgCtx, 0.85);
    CGContextStrokePath(cgCtx);
    CGPathRelease(pill);

    CGFloat cx = CGRectGetMidX(b);
    CGFloat cy = CGRectGetMidY(b);
    CGFloat arm = 3.5;
    NSColor *fg = self.darkTheme
        ? [NSColor colorWithWhite:0.96 alpha:0.94]
        : [NSColor colorWithWhite:0.16 alpha:0.88];
    CGContextSetStrokeColorWithColor(cgCtx, fg.CGColor);
    CGContextSetLineWidth(cgCtx, 1.55);
    CGContextSetLineCap(cgCtx, kCGLineCapRound);
    CGContextMoveToPoint(cgCtx, cx - arm, cy - arm);
    CGContextAddLineToPoint(cgCtx, cx + arm, cy + arm);
    CGContextMoveToPoint(cgCtx, cx - arm, cy + arm);
    CGContextAddLineToPoint(cgCtx, cx + arm, cy - arm);
    CGContextStrokePath(cgCtx);
    CGContextRestoreGState(cgCtx);
}
- (void)mouseDown:(NSEvent *)event {
    (void)event;
    if (self.onPress) {
        void (^cb)(void) = [self.onPress copy];
        cb();
    }
}
@end

// Floating liquid-glass annotation platter with hollow anchor ring and hover close button.
@interface KlausGuidePlatterView : NSView
@property(nonatomic, copy) NSString *platterKey;
@property(nonatomic, assign) BOOL isInkPlatter;
@property(nonatomic, assign) BOOL usesGlassEffect;
@property(nonatomic, assign) BOOL effectInteractive;
@property(nonatomic, assign) BOOL darkTheme;
@property(nonatomic, assign) BOOL dismissing;
@property(nonatomic, copy) NSString *backgroundMode;
@property(nonatomic, copy) NSString *textStyleName;
@property(nonatomic, assign) BOOL emphasized;
@property(nonatomic, assign) CGFloat hPadValue;
@property(nonatomic, assign) CGFloat vPadValue;
@property(nonatomic, assign) CGFloat fontSizeValue;
@property(nonatomic, strong, nullable) NSColor *customTintColor;
@property(nonatomic, strong, nullable) NSColor *resolvedTextColor;
@property(nonatomic, strong, nullable) NSAttributedString *attributedLabel;
@property(nonatomic, assign) NSRect cardLocalRect;
@property(nonatomic, assign) NSRect textLocalRect;
@property(nonatomic, assign) NSRect closeLocalRect;
@property(nonatomic, assign) NSPoint ringLocalCenter;
@property(nonatomic, assign) CGRect cardScreenTopLeft;
@property(nonatomic, assign) CGRect unionScreenTopLeft;
@property(nonatomic, assign) CGRect closeScreenTopLeft;
@property(nonatomic, assign) CGPoint ringScreenTopLeft;
@property(nonatomic, assign) BOOL pointerInside;
@property(nonatomic, assign) BOOL closeHovered;
@property(nonatomic, strong, nullable) NSTimer *closeHideTimer;
@property(nonatomic, copy, nullable) void (^onClosePressed)(void);
@property(nonatomic, strong, nullable) NSView *glassView;
@property(nonatomic, strong, nullable) KlausVibrantContentView *glassContentHost;
@property(nonatomic, strong, nullable) KlausAttributedTextView *textView;
@property(nonatomic, strong, nullable) CAShapeLayer *ringLayer;
@property(nonatomic, strong, nullable) KlausPlatterCloseButton *closeButton;
@property(nonatomic, strong, nullable) CALayer *cardLayer;
@property(nonatomic, strong, nullable) KlausSymbolBadgeView *badgeView;
@property(nonatomic, strong, nullable) CATextLayer *titleLayer;
- (void)cancelCloseHideTimer;
- (void)setCloseButtonHovered:(BOOL)hovered animated:(BOOL)animated;
- (void)renderOffscreenSnapshotInContext:(CGContextRef)cgCtx;
@end

@implementation KlausGuidePlatterView
- (void)cancelCloseHideTimer {
    if (self.closeHideTimer) {
        [self.closeHideTimer invalidate];
        self.closeHideTimer = nil;
    }
}

- (void)removeFromSuperview {
    [self cancelCloseHideTimer];
    [super removeFromSuperview];
}

- (void)hideCloseButtonNowAnimated:(BOOL)animated {
    [self cancelCloseHideTimer];
    self.closeHovered = NO;
    if (!self.closeButton) return;
    if (animated) {
        __weak KlausGuidePlatterView *weakSelf = self;
        [NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
            ctx.duration = kKlausDismissFadeDurationSec;
            ctx.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseInEaseOut];
            self.closeButton.animator.alphaValue = 0.0;
        } completionHandler:^{
            KlausGuidePlatterView *s = weakSelf;
            if (s && !s.closeHovered) s.closeButton.hidden = YES;
        }];
    } else {
        self.closeButton.alphaValue = 0.0;
        self.closeButton.hidden = YES;
    }
}

- (void)setCloseButtonHovered:(BOOL)hovered animated:(BOOL)animated {
    if (self.dismissing && hovered) return;
    if (hovered) {
        [self cancelCloseHideTimer];
        self.pointerInside = YES;
        if (!self.closeButton) {
            KlausPlatterCloseButton *btn = [[KlausPlatterCloseButton alloc] initWithFrame:self.closeLocalRect];
            btn.alphaValue = 0.0;
            btn.hidden = YES;
            btn.onPress = self.onClosePressed;
            [btn applyDarkTheme:self.darkTheme];
            if (self.glassView) {
                [self addSubview:btn positioned:NSWindowAbove relativeTo:self.glassView];
            } else {
                [self addSubview:btn];
            }
            self.closeButton = btn;
        }
        if (self.closeHovered && !self.closeButton.hidden && self.closeButton.alphaValue >= 0.99) return;
        self.closeHovered = YES;
        self.closeButton.hidden = NO;
        if (animated) {
            [NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
                ctx.duration = 0.16;
                ctx.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseOut];
                self.closeButton.animator.alphaValue = 1.0;
            } completionHandler:nil];
        } else {
            self.closeButton.alphaValue = 1.0;
        }
        return;
    }

    self.pointerInside = NO;
    if (!self.closeButton || !self.closeHovered) return;
    if (!animated) {
        [self hideCloseButtonNowAnimated:NO];
        return;
    }
    if (self.closeHideTimer) return;
    __weak KlausGuidePlatterView *weakSelf = self;
    NSTimer *timer = [NSTimer timerWithTimeInterval:kKlausCloseHoverExitDelaySec repeats:NO block:^(NSTimer * _Nonnull t) {
        (void)t;
        KlausGuidePlatterView *s = weakSelf;
        if (!s) return;
        s.closeHideTimer = nil;
        if (!s.pointerInside) {
            [s hideCloseButtonNowAnimated:YES];
        }
    }];
    [[NSRunLoop mainRunLoop] addTimer:timer forMode:NSRunLoopCommonModes];
    self.closeHideTimer = timer;
}

- (void)renderOffscreenSnapshotInContext:(CGContextRef)cgCtx {
    if (!cgCtx) return;
    if (!self.isInkPlatter) {
        if (self.layer) [self.layer renderInContext:cgCtx];
        return;
    }
    void (^drawBlock)(void) = ^{
        CGContextSaveGState(cgCtx);
        NSRect card = self.cardLocalRect;
        BOOL hasBg = ![self.backgroundMode isEqualToString:@"off"];
        if (hasBg && card.size.width > 0 && card.size.height > 0) {
            CGPathRef cardPath = CGPathCreateWithRoundedRect(NSRectToCGRect(card), kKlausPlatterCornerRadius, kKlausPlatterCornerRadius, NULL);
            NSColor *fillCol = nil;
            if ([self.backgroundMode isEqualToString:@"color"] && self.customTintColor) {
                fillCol = [self.customTintColor colorWithAlphaComponent:0.54];
            } else {
                fillCol = self.darkTheme
                    ? [NSColor colorWithSRGBRed:0.12 green:0.14 blue:0.18 alpha:0.68]
                    : [NSColor colorWithSRGBRed:0.95 green:0.97 blue:0.99 alpha:0.72];
            }
            CGContextAddPath(cgCtx, cardPath);
            CGContextSetFillColorWithColor(cgCtx, fillCol.CGColor);
            CGContextFillPath(cgCtx);
            NSColor *borderCol = self.darkTheme
                ? [NSColor colorWithWhite:1.0 alpha:0.24]
                : [NSColor colorWithWhite:0.0 alpha:0.14];
            CGContextAddPath(cgCtx, cardPath);
            CGContextSetStrokeColorWithColor(cgCtx, borderCol.CGColor);
            CGContextSetLineWidth(cgCtx, 1.0);
            CGContextStrokePath(cgCtx);
            CGPathRelease(cardPath);
        }
        if (self.ringLayer && !self.ringLayer.hidden) {
            [self.ringLayer renderInContext:cgCtx];
        }
        if (self.attributedLabel.length > 0) {
            NSGraphicsContext *nsCtx = [NSGraphicsContext graphicsContextWithCGContext:cgCtx flipped:NO];
            [NSGraphicsContext saveGraphicsState];
            [NSGraphicsContext setCurrentContext:nsCtx];
            NSRect drawRect = NSMakeRect(
                card.origin.x + self.textLocalRect.origin.x,
                card.origin.y + self.textLocalRect.origin.y,
                self.textLocalRect.size.width,
                self.textLocalRect.size.height
            );
            [self.attributedLabel drawWithRect:drawRect options:(NSStringDrawingUsesLineFragmentOrigin | NSStringDrawingUsesFontLeading)];
            [NSGraphicsContext restoreGraphicsState];
        }
        if (self.closeHovered && self.closeButton && !self.closeButton.hidden) {
            CGContextSaveGState(cgCtx);
            CGContextTranslateCTM(cgCtx, self.closeButton.frame.origin.x, self.closeButton.frame.origin.y);
            [self.closeButton renderOffscreenSnapshotInContext:cgCtx];
            CGContextRestoreGState(cgCtx);
        }
        CGContextRestoreGState(cgCtx);
    };
    if (self.effectiveAppearance) {
        [self.effectiveAppearance performAsCurrentDrawingAppearance:drawBlock];
    } else {
        drawBlock();
    }
}
@end

@interface KlausInkAnnotationEntry : NSObject
@property(nonatomic, copy) NSString *itemId;
@property(nonatomic, assign) NSRange segmentRange;
@property(nonatomic, assign) CGRect boundsScreenTopLeft;
@property(nonatomic, assign) CGRect closeScreenTopLeft;
@property(nonatomic, assign) NSRect closeLocalRect;
@property(nonatomic, assign) CGPoint anchorScreenTopLeft;
@property(nonatomic, assign) BOOL darkTheme;
@property(nonatomic, assign) BOOL pointerInside;
@property(nonatomic, assign) BOOL closeHovered;
@property(nonatomic, assign) BOOL dismissing;
@property(nonatomic, strong, nullable) KlausPlatterCloseButton *closeButton;
@property(nonatomic, strong, nullable) NSTimer *closeHideTimer;
@property(nonatomic, copy, nullable) void (^onClosePressed)(void);
- (void)cancelCloseHideTimer;
- (void)detachFromSuperview;
- (void)setCloseButtonHovered:(BOOL)hovered inHostView:(NSView *)hostView animated:(BOOL)animated;
@end

@implementation KlausInkAnnotationEntry
- (void)cancelCloseHideTimer {
    if (self.closeHideTimer) {
        [self.closeHideTimer invalidate];
        self.closeHideTimer = nil;
    }
}
- (void)detachFromSuperview {
    [self cancelCloseHideTimer];
    self.closeHovered = NO;
    self.pointerInside = NO;
    if (self.closeButton) {
        [self.closeButton removeFromSuperview];
        self.closeButton = nil;
    }
}
- (void)hideCloseButtonNowAnimated:(BOOL)animated {
    [self cancelCloseHideTimer];
    self.closeHovered = NO;
    if (!self.closeButton) return;
    if (animated) {
        __weak KlausInkAnnotationEntry *weakSelf = self;
        [NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
            ctx.duration = kKlausDismissFadeDurationSec;
            ctx.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseInEaseOut];
            self.closeButton.animator.alphaValue = 0.0;
        } completionHandler:^{
            KlausInkAnnotationEntry *s = weakSelf;
            if (s && !s.closeHovered) s.closeButton.hidden = YES;
        }];
    } else {
        self.closeButton.alphaValue = 0.0;
        self.closeButton.hidden = YES;
    }
}
- (void)setCloseButtonHovered:(BOOL)hovered inHostView:(NSView *)hostView animated:(BOOL)animated {
    if (self.dismissing && hovered) return;
    if (hovered) {
        [self cancelCloseHideTimer];
        self.pointerInside = YES;
        if (!self.closeButton && hostView) {
            KlausPlatterCloseButton *btn = [[KlausPlatterCloseButton alloc] initWithFrame:self.closeLocalRect];
            btn.alphaValue = 0.0;
            btn.hidden = YES;
            btn.onPress = self.onClosePressed;
            [btn applyDarkTheme:self.darkTheme];
            [hostView addSubview:btn];
            self.closeButton = btn;
        }
        if (self.closeHovered && self.closeButton && !self.closeButton.hidden && self.closeButton.alphaValue >= 0.99) return;
        self.closeHovered = YES;
        self.closeButton.hidden = NO;
        if (animated) {
            [NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
                ctx.duration = 0.16;
                ctx.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseOut];
                self.closeButton.animator.alphaValue = 1.0;
            } completionHandler:nil];
        } else {
            self.closeButton.alphaValue = 1.0;
        }
        return;
    }

    self.pointerInside = NO;
    if (!self.closeButton || !self.closeHovered) return;
    if (!animated) {
        [self hideCloseButtonNowAnimated:NO];
        return;
    }
    if (self.closeHideTimer) return;
    __weak KlausInkAnnotationEntry *weakSelf = self;
    NSTimer *timer = [NSTimer timerWithTimeInterval:kKlausCloseHoverExitDelaySec repeats:NO block:^(NSTimer * _Nonnull t) {
        (void)t;
        KlausInkAnnotationEntry *s = weakSelf;
        if (!s) return;
        s.closeHideTimer = nil;
        if (!s.pointerInside) {
            [s hideCloseButtonNowAnimated:YES];
        }
    }];
    [[NSRunLoop mainRunLoop] addTimer:timer forMode:NSRunLoopCommonModes];
    self.closeHideTimer = timer;
}
@end

@interface KlausAnnotationWindowAttachment : NSObject
@property(nonatomic, assign) uint32_t windowId;
@property(nonatomic, assign) CGRect initialWindowBounds;
@property(nonatomic, assign) CGRect annotationBounds;
@property(nonatomic, copy) NSSet<NSNumber *> *initialIntersectingAboveWindowIds;
@end

@implementation KlausAnnotationWindowAttachment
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
    KlausIconClose,
    KlausIconNetwork,
    KlausIconStop,
};

// SF Symbols lazily maps the system font catalog. Rasterize in a short-lived
// instance and retain just two weights of 2x alpha masks for the live panel.
enum { SymbolSide = 36, SymbolBytes = SymbolSide * SymbolSide, SymbolCount = KlausIconNetwork + 1 };
static NSData *SymbolMasks(void) {
    NSArray<NSString *> *names = @[@"mic", @"xmark", @"wifi.exclamationmark"];
    NSMutableData *atlas = [NSMutableData dataWithLength:SymbolBytes * SymbolCount * 2];
    for (NSUInteger i = 0; i < SymbolCount * 2; ++i) {
        NSImage *image = [NSImage imageWithSystemSymbolName:names[i % SymbolCount] accessibilityDescription:nil];
        if (!image) image = [NSImage imageWithSystemSymbolName:@"wifi" accessibilityDescription:nil];
        NSFontWeight weight = i < SymbolCount ? NSFontWeightSemibold : NSFontWeightBold;
        image = [image imageWithSymbolConfiguration:[NSImageSymbolConfiguration configurationWithPointSize:13 weight:weight]];
        if (!image) return nil;
        uint8_t *base = (uint8_t *)atlas.mutableBytes + SymbolBytes * i;
        uint8_t pixels[SymbolBytes * 4] = {0};
        CGColorSpaceRef rgb = CGColorSpaceCreateDeviceRGB();
        CGContextRef bitmap = CGBitmapContextCreate(pixels, SymbolSide, SymbolSide, 8, SymbolSide * 4, rgb,
                                                   (CGBitmapInfo)kCGImageAlphaPremultipliedLast | kCGBitmapByteOrder32Big);
        CGColorSpaceRelease(rgb);
        if (!bitmap) return nil;
        CGContextScaleCTM(bitmap, 2, 2);
        [NSGraphicsContext saveGraphicsState];
        NSGraphicsContext.currentContext = [NSGraphicsContext graphicsContextWithCGContext:bitmap flipped:NO];
        NSSize size = image.size;
        [image drawInRect:NSMakeRect(round(9 - size.width/2), round(9 - size.height/2), size.width, size.height)];
        [NSGraphicsContext restoreGraphicsState];
        CGContextRelease(bitmap);
        unsigned coverage = 0;
        for (size_t j = 0; j < SymbolBytes; j++) {
            base[j] = pixels[j * 4 + 3];
            coverage += base[j];
        }
        if (!coverage) return nil;
    }
    return atlas;
}

int KlausWriteSymbolMasks(void) {
    [NSApplication sharedApplication];
    NSData *data = SymbolMasks();
    return data && fwrite(data.bytes, 1, data.length, stdout) == data.length ? 0 : 1;
}

static NSData *PanelSymbols(void) {
    static NSData *masks;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        NSTask *task = [NSTask new];
        task.executableURL = NSBundle.mainBundle.executableURL;
        task.arguments = @[@"--panel-symbols"];
        task.standardInput = NSFileHandle.fileHandleWithNullDevice;
        NSPipe *pipe = [NSPipe pipe];
        task.standardOutput = pipe;
        if (task.executableURL && [task launchAndReturnError:nil]) {
            NSData *bytes = [pipe.fileHandleForReading readDataToEndOfFile];
            [task waitUntilExit];
            if (task.terminationStatus == 0 && bytes.length == 2 * SymbolCount * SymbolBytes) masks = bytes;
        }
        if (!masks) masks = SymbolMasks();
    });
    return masks;
}

@interface KlausIconButton : NSView
@property(nonatomic, assign) KlausIconKind iconKind;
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
        self.layerContentsRedrawPolicy = NSViewLayerContentsRedrawOnSetNeedsDisplay;
        self.layer.cornerRadius = 14.0;
        self.layer.masksToBounds = YES;
        self.layer.actions = @{
            @"hidden": [NSNull null],
            @"opacity": [NSNull null],
            @"contents": [NSNull null],
            @"bounds": [NSNull null],
            @"position": [NSNull null],
            @"backgroundColor": [NSNull null],
        };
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
    if (self.iconKind == KlausIconStop) {
        self.layer.backgroundColor = [NSColor colorWithWhite:self.pressed ? .3 : 0 alpha:1].CGColor;
    } else if (self.iconKind == KlausIconClose) {
        self.layer.backgroundColor = [NSColor colorWithWhite:dark ? .16 : .98 alpha:self.hovered ? 1 : .93].CGColor;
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

    if (self.iconKind == KlausIconStop) {
        [NSColor.whiteColor setFill];
        [[NSBezierPath bezierPathWithRoundedRect:NSInsetRect(self.bounds, 7.5, 7.5) xRadius:2 yRadius:2] fill];
        CGContextRestoreGState(ctx);
        return;
    }
    NSColor *fg = [NSColor colorWithWhite:self.darkTheme ? .94 : .08 alpha:self.hovered ? .95 : .62];
    NSData *masks = PanelSymbols();
    if (masks) {
        BOOL bold = NSWorkspace.sharedWorkspace.accessibilityDisplayShouldIncreaseContrast;
        NSUInteger index = self.iconKind + (bold ? SymbolCount : 0);
        const uint8_t *data = (const uint8_t *)masks.bytes + index * SymbolBytes;
        CGDataProviderRef source = CGDataProviderCreateWithData(NULL, data, SymbolBytes, NULL);
        const CGFloat decode[] = {1, 0};
        CGImageRef mask = CGImageMaskCreate(SymbolSide, SymbolSide, 8, 8, SymbolSide, source, decode, false);
        CGDataProviderRelease(source);
        CGFloat side = self.iconKind == KlausIconMic ? 17 : 13;
        NSRect rect = NSMakeRect(NSMidX(self.bounds) - side / 2, NSMidY(self.bounds) - side / 2, side, side);
        CGContextClipToMask(ctx, rect, mask);
        CGImageRelease(mask);
        [fg setFill];
        CGContextFillRect(ctx, rect);
    }
    CGContextRestoreGState(ctx);
}
@end

// Lightweight custom context menu view that avoids AppKit NSMenu / Carbon HIToolbox
// (+30 MiB RSS dirty-page allocation) and eliminates fade-out ghosting on mic toggle.
@interface KlausContextMenuView : NSView
@property(nonatomic, copy) NSArray<NSDictionary *> *items;
@property(nonatomic, assign) BOOL darkTheme;
@property(nonatomic, assign) NSInteger hoveredIndex;
@property(nonatomic, strong, nullable) NSTrackingArea *trackingArea;
@property(nonatomic, strong) CALayer *hoverLayer;
@property(nonatomic, strong) NSMutableArray<CALayer *> *sepLayers;
@property(nonatomic, strong) NSMutableArray<CATextLayer *> *titleLayers;
@property(nonatomic, strong) NSMutableArray<CATextLayer *> *checkLayers;
@property(nonatomic, copy, nullable) void (^onSelect)(NSDictionary *item);
@end

@implementation KlausContextMenuView
- (instancetype)initWithFrame:(NSRect)frame {
    self = [super initWithFrame:frame];
    if (self) {
        _hoveredIndex = -1;
        _sepLayers = [NSMutableArray array];
        _titleLayers = [NSMutableArray array];
        _checkLayers = [NSMutableArray array];
        self.wantsLayer = YES;
        self.layerContentsRedrawPolicy = NSViewLayerContentsRedrawNever;
        self.layer.cornerRadius = 11.0;
        self.layer.borderWidth = 1.0;
        self.layer.masksToBounds = YES;
        _hoverLayer = [CALayer layer];
        _hoverLayer.cornerRadius = 6.0;
        _hoverLayer.hidden = YES;
        [self.layer addSublayer:_hoverLayer];
    }
    return self;
}
- (BOOL)isFlipped { return YES; }
- (BOOL)isOpaque { return NO; }
- (BOOL)acceptsFirstMouse:(NSEvent *)event { (void)event; return YES; }
- (void)setFrame:(NSRect)frame {
    [super setFrame:frame];
    [self rebuildLayers];
}
- (void)setDarkTheme:(BOOL)darkTheme {
    _darkTheme = darkTheme;
    [self rebuildLayers];
}
- (void)setItems:(NSArray<NSDictionary *> *)items {
    _items = [items copy];
    _hoveredIndex = -1;
    [self rebuildLayers];
}
- (void)rebuildLayers {
    if (!self.layer) return;
    BOOL dark = self.darkTheme;
    CGFloat w = NSWidth(self.bounds);
    CGFloat h = NSHeight(self.bounds);
    CGFloat scale = self.window.backingScaleFactor > 0 ? self.window.backingScaleFactor : 2.0;
    NSFont *itemFont = [NSFont systemFontOfSize:12.5 weight:NSFontWeightRegular];
    NSFont *checkFont = [NSFont systemFontOfSize:12.0 weight:NSFontWeightSemibold];
    NSFont *headerFont = [NSFont systemFontOfSize:10.5 weight:NSFontWeightSemibold];

    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    self.layer.backgroundColor = (dark
        ? [NSColor colorWithRed:0.12 green:0.13 blue:0.16 alpha:0.96]
        : [NSColor colorWithRed:0.97 green:0.975 blue:0.985 alpha:0.97]).CGColor;
    self.layer.borderColor = (dark
        ? [NSColor colorWithWhite:1.0 alpha:0.16]
        : [NSColor colorWithWhite:0.0 alpha:0.12]).CGColor;

    NSColor *sepColor = dark
        ? [NSColor colorWithWhite:1.0 alpha:0.12]
        : [NSColor colorWithWhite:0.0 alpha:0.09];
    NSColor *hdrColor = dark
        ? [NSColor colorWithWhite:0.92 alpha:0.50]
        : [NSColor colorWithWhite:0.12 alpha:0.50];
    NSColor *normalFg = dark
        ? [NSColor colorWithWhite:0.95 alpha:0.95]
        : [NSColor colorWithWhite:0.08 alpha:0.92];
    NSColor *hoverBg = dark
        ? [NSColor colorWithRed:0.20 green:0.46 blue:0.95 alpha:0.92]
        : [NSColor colorWithRed:0.16 green:0.45 blue:0.95 alpha:0.90];
    self.hoverLayer.backgroundColor = hoverBg.CGColor;
    self.hoverLayer.hidden = YES;

    NSUInteger sepIdx = 0;
    NSUInteger textIdx = 0;
    NSUInteger checkIdx = 0;
    CGFloat yTop = 5.0;
    for (NSUInteger i = 0; i < self.items.count; i++) {
        NSDictionary *item = self.items[i];
        NSString *kind = item[@"kind"];
        if ([kind isEqualToString:@"separator"]) {
            CALayer *sep = sepIdx < self.sepLayers.count ? self.sepLayers[sepIdx] : nil;
            if (!sep) {
                sep = [CALayer layer];
                [self.layer addSublayer:sep];
                [self.sepLayers addObject:sep];
            }
            sep.hidden = NO;
            sep.backgroundColor = sepColor.CGColor;
            // Note: CALayer inside flipped NSView uses flipped coordinates when geometryFlipped or unflipped relative to h.
            CGFloat ly = self.layer.contentsAreFlipped ? (yTop + 4.0) : (h - (yTop + 5.0));
            sep.frame = CGRectMake(10.0, ly, fmax(0.0, w - 20.0), 1.0);
            sepIdx++;
            yTop += 9.0;
            continue;
        }
        BOOL isHeader = [kind isEqualToString:@"header"];
        CGFloat rowH = isHeader ? 20.0 : 25.0;
        BOOL hovered = (!isHeader && (NSInteger)i == self.hoveredIndex);
        if (hovered) {
            CGFloat hy = self.layer.contentsAreFlipped ? yTop : (h - yTop - rowH);
            self.hoverLayer.frame = CGRectMake(5.0, hy, fmax(0.0, w - 10.0), rowH);
            self.hoverLayer.hidden = NO;
        }
        CATextLayer *tl = textIdx < self.titleLayers.count ? self.titleLayers[textIdx] : nil;
        if (!tl) {
            tl = [CATextLayer layer];
            tl.truncationMode = kCATruncationEnd;
            tl.alignmentMode = kCAAlignmentLeft;
            [self.layer addSublayer:tl];
            [self.titleLayers addObject:tl];
        }
        tl.hidden = NO;
        tl.contentsScale = scale;
        tl.font = (__bridge CFTypeRef)(isHeader ? headerFont : itemFont);
        tl.fontSize = isHeader ? 10.5 : 12.5;
        tl.foregroundColor = (isHeader ? hdrColor : (hovered ? NSColor.whiteColor : normalFg)).CGColor;
        tl.string = item[@"title"] ?: @"";
        CGFloat textH = isHeader ? 15.0 : 17.0;
        CGFloat padTop = isHeader ? 3.0 : 4.0;
        CGFloat ty = self.layer.contentsAreFlipped ? (yTop + padTop) : (h - yTop - padTop - textH);
        tl.frame = CGRectMake(24.0, ty, fmax(0.0, w - 34.0), textH);
        textIdx++;

        if (!isHeader && [item[@"checked"] boolValue]) {
            CATextLayer *cl = checkIdx < self.checkLayers.count ? self.checkLayers[checkIdx] : nil;
            if (!cl) {
                cl = [CATextLayer layer];
                cl.alignmentMode = kCAAlignmentLeft;
                cl.string = @"✓";
                [self.layer addSublayer:cl];
                [self.checkLayers addObject:cl];
            }
            cl.hidden = NO;
            cl.contentsScale = scale;
            cl.font = (__bridge CFTypeRef)checkFont;
            cl.fontSize = 12.0;
            cl.foregroundColor = (hovered ? NSColor.whiteColor : normalFg).CGColor;
            cl.frame = CGRectMake(10.0, ty, 14.0, 17.0);
            checkIdx++;
        }
        yTop += rowH;
    }
    for (NSUInteger j = sepIdx; j < self.sepLayers.count; j++) self.sepLayers[j].hidden = YES;
    for (NSUInteger j = textIdx; j < self.titleLayers.count; j++) self.titleLayers[j].hidden = YES;
    for (NSUInteger j = checkIdx; j < self.checkLayers.count; j++) self.checkLayers[j].hidden = YES;
    [CATransaction commit];
}
- (void)updateTrackingAreas {
    [super updateTrackingAreas];
    if (self.trackingArea) [self removeTrackingArea:self.trackingArea];
    self.trackingArea = [[NSTrackingArea alloc] initWithRect:self.bounds
        options:(NSTrackingMouseMoved | NSTrackingMouseEnteredAndExited | NSTrackingActiveAlways | NSTrackingInVisibleRect)
        owner:self userInfo:nil];
    [self addTrackingArea:self.trackingArea];
}
- (NSInteger)itemIndexAtPoint:(NSPoint)pt {
    CGFloat y = 5.0;
    for (NSUInteger i = 0; i < self.items.count; i++) {
        NSDictionary *item = self.items[i];
        NSString *kind = item[@"kind"];
        CGFloat rowH = [kind isEqualToString:@"separator"] ? 9.0 : ([kind isEqualToString:@"header"] ? 20.0 : 25.0);
        if (pt.y >= y && pt.y < y + rowH && pt.x >= 4.0 && pt.x <= NSWidth(self.bounds) - 4.0) {
            return [kind isEqualToString:@"item"] ? (NSInteger)i : -1;
        }
        y += rowH;
    }
    return -1;
}
- (void)mouseMoved:(NSEvent *)event {
    NSPoint pt = [self convertPoint:event.locationInWindow fromView:nil];
    NSInteger next = [self itemIndexAtPoint:pt];
    if (next != self.hoveredIndex) {
        self.hoveredIndex = next;
        [self rebuildLayers];
    }
}
- (void)mouseExited:(NSEvent *)event {
    (void)event;
    if (self.hoveredIndex != -1) {
        self.hoveredIndex = -1;
        [self rebuildLayers];
    }
}
- (void)mouseDown:(NSEvent *)event {
    [self mouseMoved:event];
}
- (void)mouseUp:(NSEvent *)event {
    NSPoint pt = [self convertPoint:event.locationInWindow fromView:nil];
    NSInteger idx = [self itemIndexAtPoint:pt];
    if (idx >= 0 && (NSUInteger)idx < self.items.count && self.onSelect) {
        NSDictionary *chosen = self.items[(NSUInteger)idx];
        void (^cb)(NSDictionary *) = [self.onSelect copy];
        cb(chosen);
    }
}
@end

// The input stays docked. Context actions are independent of editor focus.
@interface KlausIslandRootView : NSView
@property(nonatomic) BOOL chinese, spoken, listening, canUndo, canPause, paused;
@property(nonatomic, copy) NSString *speed;
@property(nonatomic, copy, nullable) void (^onRequestContextMenu)(NSPoint screenPt);
@end

@implementation KlausIslandRootView
- (void)rightMouseDown:(NSEvent *)event {
    if (self.onRequestContextMenu && self.window) {
        NSPoint winPt = event.locationInWindow;
        NSRect screenRect = [self.window convertRectToScreen:NSMakeRect(winPt.x, winPt.y, 1, 1)];
        self.onRequestContextMenu(screenRect.origin);
        return;
    }
    [super rightMouseDown:event];
}
- (void)mouseDown:(NSEvent *)event {
    if ((event.modifierFlags & NSEventModifierFlagControl) != 0 && self.onRequestContextMenu && self.window) {
        NSPoint winPt = event.locationInWindow;
        NSRect screenRect = [self.window convertRectToScreen:NSMakeRect(winPt.x, winPt.y, 1, 1)];
        self.onRequestContextMenu(screenRect.origin);
        return;
    }
    [super mouseDown:event];
}
@end

// ---------------------------------------------------------------------------
// Unified Native AppKit + Metal Overlay Manager (demand-driven CVDisplayLink)
// ---------------------------------------------------------------------------

// Independent utility panels share the overlay process and its local event channel.
static NSColor *UtilityColor(NSString *hex, CGFloat alpha) {
    simd_float4 rgb = ParseHexColor(hex, simd_make_float4(.14, .39, .92, 1));
    return [NSColor colorWithRed:rgb.x green:rgb.y blue:rgb.z alpha:alpha];
}

@interface KlausUtilityPanel : KlausCompanionPanel
@property(nonatomic, copy) NSDictionary *model;
@property(nonatomic, strong) KlausImeInputView *filter;
@property(nonatomic, strong) KlausImeInputView *note;
@property(nonatomic, copy) NSString *savedRules;
@property(nonatomic, strong) KlausImeInputView *rules;
@property(nonatomic, strong) NSTimer *hoverTimer;
@property(nonatomic) NSInteger firstNote;
@property(nonatomic) BOOL dark;
- (void)render:(NSDictionary *)model;
@end

@implementation KlausUtilityPanel
- (void)sendAction:(NSString *)action value:(NSString *)text identifier:(NSString *)identifier {
    EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": self.model[@"surface"], @"action": action,
                       @"text": text ?: @"", @"requestId": identifier ?: @""});
}

- (void)clicked:(KlausPillButton *)button {
    NSString *action = button.identifier;
    NSString *identifier = self.model[@"id"];
    if ([action isEqualToString:@"toggle"] || [action isEqualToString:@"delete"]) {
        NSArray *notes = self.model[@"taskNotes"];
        if (button.tag < 0 || (NSUInteger)button.tag >= notes.count) return;
        identifier = notes[button.tag][@"id"];
    }
    NSString *value = nil;
    if ([action isEqualToString:@"add"]) {
        value = self.note.stringValue;
        if (!value.length) return;
        self.note.stringValue = @"";
    }
    if ([action isEqualToString:@"rules"]) value = self.rules.stringValue;
    [self sendAction:action value:value identifier:identifier];
}

- (KlausPillButton *)button:(NSString *)title action:(NSString *)action frame:(NSRect)frame {
    KlausPillButton *button = [[KlausPillButton alloc] initWithTitle:title target:self action:@selector(clicked:)];
    button.frame = frame;
    button.identifier = action;
    [button applyThemeDark:self.dark];
    [self.contentView addSubview:button];
    return button;
}

- (void)label:(NSString *)text frame:(NSRect)frame emphasis:(BOOL)emphasis {
    CATextLayer *label = KlausMakeTextLayer(frame, emphasis ? 13 : 12, emphasis, frame.size.height > 24);
    label.string = text ?: @"";
    label.foregroundColor = (self.dark ? [NSColor whiteColor] : [NSColor colorWithWhite:.09 alpha:1]).CGColor;
    [self.contentView.layer addSublayer:label];
}

- (void)blurWithTint:(NSColor *)color {
    CALayer *blur = KlausCreateBackdropLayer(self.contentView.bounds, 14);
    if (blur && KlausSetBackdropActive(blur, YES, 18)) [self.contentView.layer insertSublayer:blur atIndex:0];
    CALayer *tint = [CALayer layer];
    tint.frame = self.contentView.bounds;
    tint.backgroundColor = color.CGColor;
    [self.contentView.layer insertSublayer:tint atIndex:blur.superlayer ? 1 : 0];
}

- (void)drawCanvas {
    NSDictionary *data = self.model;
    CGFloat w = self.frame.size.width, h = self.frame.size.height;
    if ([data[@"frosted"] boolValue]) {
        [self blurWithTint:data[@"tint"] ? UtilityColor(data[@"tint"], .24) : [NSColor colorWithWhite:.1 alpha:.28]];
    }
    CALayer *ink = [CALayer layer];
    ink.frame = self.contentView.bounds;
    [self.contentView.layer addSublayer:ink];
    NSArray *inkList = [data[@"ink"] isKindOfClass:NSArray.class] ? data[@"ink"] : @[];
    NSArray *shapeList = [data[@"shapes"] isKindOfClass:NSArray.class] ? data[@"shapes"] : @[];
    for (NSDictionary *item in [inkList arrayByAddingObjectsFromArray:shapeList]) {
        NSString *shape = item[@"shape"], *tool = item[@"tool"];
        BOOL erase = [tool isEqualToString:@"eraser"];
        CGFloat opacity = tool ? [item[@"opacity"] doubleValue] : 1;
        NSColor *color = UtilityColor(item[@"color"], erase ? 1 : opacity);
        CAShapeLayer *stroke = [CAShapeLayer layer];
        stroke.frame = self.contentView.bounds;
        stroke.strokeColor = color.CGColor;
        stroke.fillColor = nil;
        stroke.lineWidth = tool ? [item[@"width"] doubleValue] : 2.5;
        stroke.lineCap = [item[@"linecap"] isEqual:@"square"] ? kCALineCapSquare : kCALineCapRound;
        stroke.lineJoin = kCALineJoinRound;
        stroke.lineDashPattern = item[@"dash"];
        if (erase) stroke.compositingFilter = @"destinationOutBlendMode";
        if ([tool isEqual:@"pen5"]) {
            stroke.shadowColor = color.CGColor;
            stroke.shadowOpacity = .95;
            stroke.shadowRadius = 5;
            stroke.shadowOffset = CGSizeZero;
        }
        if ([tool isEqual:@"selection"]) {
            stroke.lineDashPattern = @[@7, @5];
            CABasicAnimation *march = [CABasicAnimation animationWithKeyPath:@"lineDashPhase"];
            march.byValue = @(-12);
            march.duration = .6;
            march.repeatCount = HUGE_VALF;
            [stroke addAnimation:march forKey:@"march"];
        }
        NSDictionary *r = item[@"rect"] ?: item;
        CGFloat x = [r[@"x"] doubleValue], y = h - [r[@"y"] doubleValue];
        CGMutablePathRef path = CGPathCreateMutable();
        if (item[@"rect"] || [shape isEqual:@"rect"] || [shape isEqual:@"circle"]) {
            BOOL circle = [shape isEqual:@"circle"];
            CGFloat width = [(r[@"w"] ?: r[@"width"] ?: (circle ? @48 : @80)) doubleValue];
            CGFloat height = [(r[@"h"] ?: r[@"height"] ?: (circle ? @48 : @50)) doubleValue];
            CGFloat radius = MIN(MIN(width, height) / 2, [(r[@"r"] ?: r[@"radius"] ?: @10) doubleValue]);
            if (circle) CGPathAddEllipseInRect(path, NULL, CGRectMake(x-width/2, y-height/2, width, height));
            else CGPathAddRoundedRect(path, NULL, CGRectMake(x, y-height, width, height), radius, radius);
            stroke.fillColor = tool ? color.CGColor : [color colorWithAlphaComponent:.14].CGColor;
            if (tool) stroke.strokeColor = nil;
        } else if (item[@"points"]) {
            BOOL first = YES;
            for (NSDictionary *point in item[@"points"]) {
                CGFloat px = [point[@"x"] doubleValue], py = h - [point[@"y"] doubleValue];
                if (first) CGPathMoveToPoint(path, NULL, px, py);
                else CGPathAddLineToPoint(path, NULL, px, py);
                first = NO;
            }
        } else if ([shape isEqual:@"line"] || [shape isEqual:@"arrow"]) {
            CGFloat tx = [r[@"toX"] doubleValue], ty = h - [r[@"toY"] doubleValue];
            CGPathMoveToPoint(path, NULL, x, y);
            CGPathAddLineToPoint(path, NULL, tx, ty);
            if ([shape isEqual:@"arrow"]) {
                CGFloat angle = atan2(ty-y, tx-x);
                for (int side = -1; side <= 1; side += 2) {
                    CGPathMoveToPoint(path, NULL, tx, ty);
                    CGPathAddLineToPoint(path, NULL, tx-11*cos(angle+side*.5), ty-11*sin(angle+side*.5));
                }
            }
        }
        stroke.path = path;
        CGPathRelease(path);
        CALayer *parent = tool && ![tool isEqual:@"selection"] ? ink : self.contentView.layer;
        [parent addSublayer:stroke];
        NSDictionary *text = item[@"text"];
        if (text || item[@"label"]) {
            CGFloat size = text ? [text[@"size"] doubleValue] : 13;
            CGFloat left = text ? [text[@"x"] doubleValue] : x;
            CGFloat bottom = text ? h-[text[@"y"] doubleValue]-4 : MIN(h-20, y+4);
            CATextLayer *label = KlausMakeTextLayer(CGRectMake(left, bottom, MAX(1,w-left), size+8), size, YES, NO);
            label.foregroundColor = text ? color.CGColor : NSColor.whiteColor.CGColor;
            label.string = text[@"value"] ?: item[@"label"];
            label.shadowOpacity = .9;
            label.shadowRadius = 2;
            label.shadowOffset = CGSizeZero;
            [parent addSublayer:label];
        }
    }
    [self label:data[@"title"] frame:NSMakeRect(14,h-30,w-58,20) emphasis:YES];
    [self button:@"×" action:@"close" frame:NSMakeRect(w-34,h-32,24,24)];
}

- (KlausImeInputView *)editor:(NSString *)placeholder action:(NSString *)action frame:(NSRect)frame {
    KlausImeInputView *field = [[KlausImeInputView alloc] initWithFrame:frame];
    field.placeholderString = placeholder;
    field.layer.cornerRadius = 5;
    __weak KlausUtilityPanel *panel = self;
    __weak KlausImeInputView *weakField = field;
    field.onRequestFocus = ^{
        panel.allowsKeyInput = YES;
        for (KlausImeInputView *other in @[panel.filter, panel.note, panel.rules]) {
            other.inputFocused = NO;
            [other refreshAppearance];
        }
        [panel makeKeyAndOrderFront:nil];
        [panel makeFirstResponder:weakField];
        weakField.inputFocused = YES;
        [weakField refreshAppearance];
    };
    field.onSubmit = ^{
        if ([action isEqual:@"filter"]) return;
        NSString *value = weakField.stringValue;
        if ([action isEqual:@"add"]) {
            if (!value.length) return;
            weakField.stringValue = @"";
        }
        [panel sendAction:action value:value identifier:nil];
    };
    field.onEscape = ^{ [panel resignKeyWindow]; };
    return field;
}

- (void)resignKeyWindow {
    [super resignKeyWindow];
    self.allowsKeyInput = NO;
    self.filter.inputFocused = NO;
    [self.filter refreshAppearance];
    self.note.inputFocused = NO;
    self.rules.inputFocused = NO;
    [self.note refreshAppearance];
    [self.rules refreshAppearance];
}

- (void)scrollWheel:(NSEvent *)event {
    if (!self.note || !event.scrollingDeltaY) return;
    self.firstNote += event.scrollingDeltaY < 0 ? 1 : -1;
    [self render:self.model];
}

- (void)drawNotes:(BOOL)zh {
    CGFloat w = self.frame.size.width, h = self.frame.size.height;
    [self label:zh ? @"屏幕协作笔记" : @"Companion notes" frame:NSMakeRect(14,h-33,w-190,22) emphasis:YES];
    BOOL pinned = [self.model[@"alwaysOnTop"] boolValue];
    self.level = pinned ? NSFloatingWindowLevel : NSNormalWindowLevel;
    [self button:pinned ? (zh ? @"取消置顶" : @"Unpin") : (zh ? @"置顶" : @"Pin") action:@"pin" frame:NSMakeRect(w-185,h-38,61,26)];
    [self button:zh ? @"清除已完成" : @"Clear done" action:@"clear-done" frame:NSMakeRect(w-120,h-38,76,26)];
    [self button:@"×" action:@"close" frame:NSMakeRect(w-39,h-38,26,26)];
    if (!self.note) {
        self.filter = [self editor:zh ? @"筛选笔记…" : @"Filter notes…" action:@"filter" frame:NSMakeRect(14,h-110,w-28,24)];
        __weak KlausUtilityPanel *panel = self;
        self.filter.onTextChanged = ^(NSString * __unused text) {
            panel.firstNote = 0;
            [panel render:panel.model];
        };
        self.note = [self editor:zh ? @"添加笔记" : @"Add note" action:@"add" frame:NSMakeRect(14,h-76,w-85,24)];
        self.rules = [self editor:zh ? @"自定义规则" : @"Custom rules" action:@"rules" frame:NSMakeRect(14,16,w-85,24)];
    }
    NSString *saved = self.model[@"customRules"] ?: @"";
    if (![self.savedRules isEqual:saved] && !self.rules.inputFocused) {
        self.savedRules = saved;
        self.rules.stringValue = saved;
    }
    for (KlausImeInputView *field in @[self.filter, self.note, self.rules]) {
        field.darkTheme = self.dark;
        field.layer.backgroundColor = [NSColor colorWithWhite:self.dark ? 1 : 0 alpha:.09].CGColor;
        if (!field.superview) [self.contentView addSubview:field];
        [field refreshAppearance];
    }
    [self button:zh ? @"添加" : @"Add" action:@"add" frame:NSMakeRect(w-62,h-77,48,26)];
    [self label:zh ? @"自定义规则" : @"Custom rules" frame:NSMakeRect(14,48,w-28,20) emphasis:YES];
    [self button:zh ? @"保存" : @"Save" action:@"rules" frame:NSMakeRect(w-62,15,48,26)];
    NSArray *notes = self.model[@"taskNotes"];
    NSString *query = [self.filter.stringValue stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    NSArray *allNotes = notes;
    if (query.length) {
        notes = [notes filteredArrayUsingPredicate:[NSPredicate predicateWithBlock:^BOOL(NSDictionary *row, NSDictionary * __unused bindings) {
            return [row[@"text"] localizedCaseInsensitiveContainsString:query];
        }]];
    }
    NSInteger capacity = floor((h-192)/48);
    self.firstNote = MAX(0, MIN(self.firstNote, (NSInteger)notes.count-capacity));
    if (!notes.count) [self label:zh ? @"暂无笔记" : @"No notes yet" frame:NSMakeRect(16,h-146,w-30,22) emphasis:NO];
    for (NSInteger i=self.firstNote; i<MIN((NSInteger)notes.count,self.firstNote+capacity); i++) {
        NSDictionary *row = notes[i];
        NSInteger index = [allNotes indexOfObjectIdenticalTo:row];
        CGFloat y = h-158-(i-self.firstNote)*48;
        // Align the controls with the first line even when the note wraps.
        CGFloat controlY = y + 36 - 8 - 12;
        [self button:[row[@"done"] boolValue] ? @"✓" : @"○" action:@"toggle" frame:NSMakeRect(14,controlY,24,24)].tag = index;
        [self label:row[@"text"] frame:NSMakeRect(48,y,w-96,36) emphasis:NO];
        [self button:@"×" action:@"delete" frame:NSMakeRect(w-38,controlY,24,24)].tag = index;
    }
}

- (void)drawDiagnostics:(BOOL)zh {
    [self label:zh ? @"控屏诊断 HUD" : @"Computer Use Diagnostics" frame:NSMakeRect(12,158,222,21) emphasis:YES];
    [self button:zh ? @"绘图日志" : @"Drawing logs" action:@"logs" frame:NSMakeRect(241,155,90,24)];
    NSArray *keys = @[@"fgLabel", @"boundsLabel", @"secureLabel", @"virtualInputLabel", @"frameGateLabel", @"softYield", @"guideLabel"];
    NSArray *titles = zh ? @[@"前台窗口",@"窗口范围",@"安全输入",@"虚拟输入",@"帧过滤",@"让行",@"引导"]
                         : @[@"Foreground",@"Bounds",@"Secure input",@"Routing",@"Frame gate",@"Yield",@"Guide"];
    for (NSUInteger i=0; i<keys.count; i++) {
        NSString *line = [NSString stringWithFormat:@"%@    %@", titles[i], self.model[keys[i]] ?: @"—"];
        [self label:line frame:NSMakeRect(12,133-i*18,318,18) emphasis:NO];
    }
    [self label:[self.model[@"trace"] boolValue] ? (zh ? @"绘图追踪已开启" : @"Drawing trace on") : (zh ? @"绘图追踪已关闭" : @"Drawing trace off") frame:NSMakeRect(12,6,318,18) emphasis:NO];
    if (!self.hoverTimer) {
        __weak KlausUtilityPanel *panel = self;
        self.hoverTimer = [NSTimer scheduledTimerWithTimeInterval:.08 repeats:YES block:^(NSTimer *timer) {
            KlausUtilityPanel *owner = panel;
            if (!owner) { [timer invalidate]; return; }
            owner.ignoresMouseEvents = !NSPointInRect([owner convertPointFromScreen:NSEvent.mouseLocation], NSMakeRect(241,155,90,24));
        }];
    }
}

- (void)render:(NSDictionary *)model {
    self.model = model;
    self.dark = IsDarkThemeForPreference(model[@"theme"] ?: @"system");
    BOOL zh = [model[@"language"] isEqual:@"zh"];
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    for (NSView *view in [self.contentView.subviews copy]) {
        if (view != self.filter && view != self.note && view != self.rules) [view removeFromSuperview];
    }
    for (CALayer *layer in [self.contentView.layer.sublayers copy]) {
        if (layer != self.filter.layer && layer != self.note.layer && layer != self.rules.layer) [layer removeFromSuperlayer];
    }
    if ([model[@"surface"] isEqual:@"canvas"]) {
        self.dark = YES;
        [self drawCanvas];
    } else {
        [self blurWithTint:[NSColor colorWithWhite:self.dark ? .09 : .98 alpha:.90]];
        if ([model[@"surface"] isEqual:@"notes"]) [self drawNotes:zh];
        else [self drawDiagnostics:zh];
    }
    [CATransaction commit];
}
- (void)close {
    [self.hoverTimer invalidate];
    self.hoverTimer = nil;
    [super close];
}
@end

@interface KlausOverlayManager : NSObject <NSWindowDelegate> {
    dispatch_source_t _frameTimer;
    uint64_t _frameInterval;
}
@property(nonatomic, strong) NSMutableDictionary<NSString *, KlausUtilityPanel *> *utilities;
@property(nonatomic, assign) BOOL displayLinkRunning;
@property(nonatomic, assign) CFTimeInterval lastTickTime;
@property(nonatomic, assign) NSUInteger totalRenderedFrames;
@property(nonatomic, assign) double measuredFps;
@property(nonatomic, assign) NSUInteger fpsWindowFrames;
@property(nonatomic, assign) CFTimeInterval fpsWindowStart;
@property(nonatomic, copy) NSString *themePref;
@property(nonatomic, assign) BOOL reducedMotion;

@property(nonatomic) CFTimeInterval flightStarted;
@property(nonatomic) NSPoint flightHome, flightDock;
// Surface 1: Companion Island + Receipt Card
@property(nonatomic, strong, nullable) NSPanel *islandPanel;
@property(nonatomic, strong, nullable) KlausIslandRootView *islandRootView;
@property(nonatomic, strong) NSArray<CALayer *> *inputDots;
@property(nonatomic, strong) NSPanel *answerPanel;
@property(nonatomic, copy) NSString *lastAnswer;
@property(nonatomic, strong) NSTimer *answerExpiry;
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
@property(nonatomic, strong) KlausIconButton *networkIcon;
@property(nonatomic, strong, nullable) KlausIconButton *islandMicBtn;
@property(nonatomic, strong, nullable) KlausIconButton *islandStopBtn;
@property(nonatomic, strong, nullable) KlausIconButton *islandCloseBtn;
@property(nonatomic, strong, nullable) NSView *islandComposerBox;
@property(nonatomic, strong, nullable) KlausImeInputView *islandTextField;
@property(nonatomic, assign) BOOL islandInputFocused;
@property(nonatomic, strong, nullable) NSRunningApplication *previousFocusedApp;
@property(nonatomic, assign) BOOL islandActive;
@property(nonatomic, assign) BOOL islandAnimating;
@property(nonatomic, assign) BOOL islandDarkTheme;
@property(nonatomic, assign) BOOL islandVoiceActive;
@property(nonatomic, assign) BOOL islandMuted;
@property(nonatomic, assign) BOOL islandCanPause;
@property(nonatomic, assign) BOOL islandCanUndo;
@property(nonatomic, assign) BOOL islandGlassApplied;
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
@property(nonatomic, strong) NSMutableDictionary<NSString *, KlausGuidePlatterView *> *guidePlattersById;
@property(nonatomic, strong) NSMutableDictionary<NSString *, KlausInkAnnotationEntry *> *guideInkEntriesById;
@property(nonatomic, strong) NSMutableDictionary<NSString *, KlausAnnotationWindowAttachment *> *guideWindowAttachmentsById;
@property(nonatomic, strong, nullable) NSArray<NSDictionary *> *testWindowSnapshotOverride;
@property(nonatomic, strong, nullable) id guideHoverGlobalMonitor;
@property(nonatomic, strong, nullable) id guideHoverLocalMonitor;
@property(nonatomic, strong, nullable) id guideClickGlobalMonitor;
@property(nonatomic, strong, nullable) id guideClickLocalMonitor;
@property(nonatomic, strong, nullable) NSTimer *guideWindowTrackTimer;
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
@property(nonatomic, assign) BOOL confirmAutoCountdown;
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

// Surface 6: Lightweight Island Context Menu (zero-NSMenu/HIToolbox RSS footprint)
@property(nonatomic, strong, nullable) NSPanel *contextMenuPanel;
@property(nonatomic, strong, nullable) KlausContextMenuView *contextMenuView;
@property(nonatomic, strong, nullable) id contextMenuLocalMonitor;
@property(nonatomic, strong, nullable) id contextMenuGlobalMonitor;

+ (instancetype)shared;
- (void)tickOnMainThread;
- (void)hideConfirmPill;
- (void)closeIslandContextMenu;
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

// The Dock publishes its tiles to trusted accessibility clients. Never request
// permission to animate. A hidden Dock or an unavailable tile uses its edge.
static id DockAttribute(AXUIElementRef element, CFStringRef key) {
    CFTypeRef value = NULL;
    AXUIElementCopyAttributeValue(element, key, &value);
    return CFBridgingRelease(value);
}

static NSPoint DockAnchor(NSScreen *screen) {
    NSRect bounds = screen.frame, work = screen.visibleFrame;
    if (AXIsProcessTrusted()) {
        pid_t owner = [NSProcessInfo.processInfo.environment[@"KLAUS_HOST_PID"] intValue];
        NSURL *url = [NSRunningApplication runningApplicationWithProcessIdentifier:owner > 0 ? owner : getppid()].bundleURL;
        NSRunningApplication *dock = [NSRunningApplication runningApplicationsWithBundleIdentifier:@"com.apple.dock"].firstObject;
        if (url && dock) {
            AXUIElementRef app = AXUIElementCreateApplication(dock.processIdentifier);
            AXUIElementSetMessagingTimeout(app, .04);
            NSArray *lists = DockAttribute(app, kAXChildrenAttribute);
            CFRelease(app);
            for (id list in lists) {
                for (id tile in DockAttribute((__bridge AXUIElementRef)list, kAXChildrenAttribute)) {
                    AXUIElementRef item = (__bridge AXUIElementRef)tile;
                    if (![url isEqual:DockAttribute(item, kAXURLAttribute)]) continue;
                    id position = DockAttribute(item, kAXPositionAttribute), size = DockAttribute(item, kAXSizeAttribute);
                    CGPoint p; CGSize s;
                    if (!position || !size || !AXValueGetValue((__bridge AXValueRef)position, kAXValueCGPointType, &p) ||
                        !AXValueGetValue((__bridge AXValueRef)size, kAXValueCGSizeType, &s)) continue;
                    NSPoint center = NSMakePoint(p.x + s.width/2, NSMaxY(PrimaryGlobalScreen().frame) - p.y - s.height/2);
                    if (NSPointInRect(center, bounds)) return center;
                }
            }
        }
    }
    if (NSMinX(work) > NSMinX(bounds)) return NSMakePoint(NSMinX(work), NSMidY(work));
    if (NSMaxX(work) < NSMaxX(bounds)) return NSMakePoint(NSMaxX(work), NSMidY(work));
    return NSMakePoint(NSMidX(work), NSMinY(work));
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
    self.islandPhase = @"idle";
    self.islandLang = @"en";
    self.islandBlurEngine = @"CABackdropLayer";
    self.islandPlaceholder = @"Speak or type...";
    self.islandDraftText = [NSMutableString string];
    self.islandReplyText = @"";
    self.guidePlatterViews = [NSMutableArray array];
    self.guidePlattersById = [NSMutableDictionary dictionary];
    self.guideInkEntriesById = [NSMutableDictionary dictionary];
    self.guideWindowAttachmentsById = [NSMutableDictionary dictionary];
    [[NSWorkspace sharedWorkspace].notificationCenter addObserver:self
                                                         selector:@selector(onWorkspaceAppActivated:)
                                                             name:NSWorkspaceDidActivateApplicationNotification
                                                           object:nil];
    [NSWorkspace.sharedWorkspace.notificationCenter addObserver:self selector:@selector(spaceChanged:)
        name:NSWorkspaceActiveSpaceDidChangeNotification object:nil];
    return self;
}

- (void)spaceChanged:(NSNotification *)notification {
    (void)notification;
    [self finishFlight];
    if ((!self.islandActive && !self.receiptActive) || self.reducedMotion || EffectiveReducedMotion(nil)) return;
    CALayer *root = self.islandRootView.layer;
    CAKeyframeAnimation *fade = [CAKeyframeAnimation animationWithKeyPath:@"opacity"];
    fade.values = @[@(root.presentationLayer ? root.presentationLayer.opacity : root.opacity), @0, @0, @1];
    fade.keyTimes = @[@0, @.24, @.52, @1];
    fade.duration = .32;
    [root addAnimation:fade forKey:@"spaceFade"];
}

- (void)finishFlight {
    if (!self.flightStarted) return;
    self.flightStarted = 0;
    [self.islandRootView.layer removeAnimationForKey:@"dockScale"];
    [self.islandPanel setFrameOrigin:self.flightHome];
    if (!self.islandActive) {
        KlausHideOverlayPanel(self.islandPanel);
        KlausSetBackdropActive(self.islandBackdropLayer, NO, 0);
        self.islandPublicGlassView.hidden = YES;
        self.islandContainer.hidden = YES;
        self.islandHaloView.submitPulse = 0;
        [self.islandHaloView releaseDrawableBacking];
    } else if (!self.pointerPassthroughDepth) self.islandPanel.ignoresMouseEvents = NO;
}

- (void)startFlightOpening:(BOOL)opening {
    [self finishFlight];
    NSRect frame = self.islandPanel.frame;
    NSPoint dock = DockAnchor(self.islandPanel.screen ?: PrimaryGlobalScreen());
    self.flightDock = NSMakePoint(dock.x - frame.size.width/2, dock.y - frame.size.height/2);
    self.flightHome = frame.origin;
    self.islandPanel.ignoresMouseEvents = YES;
    if (opening) [self.islandPanel setFrameOrigin:self.flightDock];
    CASpringAnimation *spring = [CASpringAnimation animationWithKeyPath:@"transform.scale"];
    spring.fromValue = opening ? @.12 : @1;
    spring.toValue = opening ? @1 : @.12;
    spring.stiffness = 300;
    spring.damping = opening ? 25 : 34;
    spring.duration = .34;
    spring.fillMode = kCAFillModeForwards;
    spring.removedOnCompletion = NO;
    [self.islandRootView.layer addAnimation:spring forKey:@"dockScale"];
    self.flightStarted = CACurrentMediaTime();
    [self updateDisplayLinkState];
}

- (void)advanceFlight {
    CGFloat t = (CACurrentMediaTime() - self.flightStarted) / .34;
    if (t >= 1 || self.reducedMotion) { [self finishFlight]; return; }
    CGFloat progress = t*t*(3 - 2*t);
    if (self.islandActive) progress = 1 - progress;
    NSPoint a = self.flightHome, b = self.flightDock;
    [self.islandPanel setFrameOrigin:NSMakePoint(round(a.x + (b.x-a.x)*progress), round(a.y + (b.y-a.y)*progress))];
}

- (BOOL)needsAnimationTick {
    if (self.flightStarted) return YES;
    if (self.pointerActive && self.pointerView.animating) return YES;
    if (self.islandActive && self.islandHaloView && self.islandHaloView.submitPulse > 0.0f && self.islandHaloView.submitPulse < 1.0f && !self.reducedMotion) return YES;
    if (self.islandActive && self.islandAnimating && !self.reducedMotion) return YES;
    if (self.receiptActive && self.islandHaloView.receiptMode && fabsf(self.islandHaloView.targetFoldProgress - self.islandHaloView.foldProgress) > 0.005f) return YES;
    if (self.confirmActive && self.confirmDeadline > 0) return YES;
    return NO;
}

- (void)updateDisplayLinkState {
    BOOL needed = [self needsAnimationTick];
    // Fast transitions keep the display cadence. A steady voice meter gets
    // new samples every 50 ms and the confirmation clock only shows tenths.
    BOOL transition = self.flightStarted || (self.pointerActive && self.pointerView.animating)
        || self.receiptActive || self.islandHaloView.submitPulse > 0;
    uint64_t interval = 8333333ULL;
    if (!transition) {
        if (self.islandVoiceActive) interval = 40000000ULL;
        else if (!self.islandAnimating && self.confirmActive) interval = 100000000ULL;
    }
    if (needed && self.displayLinkRunning && _frameInterval != interval) {
        dispatch_source_set_timer(_frameTimer, DISPATCH_TIME_NOW, interval, 500000ULL);
    }
    _frameInterval = interval;
    if (needed && !self.displayLinkRunning) {
        self.lastTickTime = CFAbsoluteTimeGetCurrent();
        self.fpsWindowStart = self.lastTickTime;
        self.fpsWindowFrames = 0;
        if (!_frameTimer) {
            dispatch_source_t timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
            dispatch_source_set_timer(timer, DISPATCH_TIME_NOW, interval, 500000ULL);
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
    if (self.flightStarted) [self advanceFlight];

    if (self.pointerActive && self.pointerView.animating) {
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
        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        self.confirmTimerLayer.string = [NSString stringWithFormat:@"%.1fs", rem];
        if (self.confirmRingLayer && self.confirmDurationSec > 0.0) {
            KlausUpdateConfirmRingLayer(self.confirmRingLayer, (CGFloat)fmin(1.0, fmax(0.0, rem / self.confirmDurationSec)), self.confirmDarkTheme);
        }
        [CATransaction commit];
        if (rem <= 0.0) {
            NSString *rid = self.confirmRequestId ?: @"";
            [self hideConfirmPill];
            EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"confirmPill", @"action": self.confirmAutoCountdown ? @"allow" : @"deny", @"requestId": rid, @"method": @"timeout"});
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
    // 0x10016a960 / 0x1003a1b04: sample focus before the stop transition.
    EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"companionIsland", @"action": @"stopSession",
                       @"inputFocused": @(self.islandTextField.inputFocused)});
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
    KlausImeInputView *tf = [[KlausImeInputView alloc] initWithFrame:self.islandComposerBox.bounds];
    __weak KlausOverlayManager *weakSelf = self;
    tf.onRequestFocus = ^{
        [weakSelf focusIslandTextField];
    };
    tf.onTextChanged = ^(NSString *text) {
        [weakSelf.islandDraftText setString:(text ?: @"")];
    };
    tf.onSubmit = ^{
        [weakSelf onIslandSendClicked:nil];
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
    if (!self.islandActive || self.receiptActive || !self.islandPanel) return;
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
    if (restore && wasFocused) {
        if ([NSApp isActive]) {
            [NSApp deactivate];
        }
        if (prevApp && !prevApp.terminated && prevApp.processIdentifier != getpid()) {
            [prevApp activateWithOptions:0];
        }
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

- (NSDictionary * _Nullable)islandVisibleBoundsTopLeft {
    if (!self.islandPanel) return nil;
    NSScreen *primary = PrimaryGlobalScreen();
    CGFloat primaryMaxY = primary ? NSMaxY(primary.frame) : 900.0;
    NSRect home = self.islandPanel.frame;
    if (self.flightStarted) home.origin = self.flightHome;
    NSRect vis = NSInsetRect(home, kKlausIslandShadowPad, kKlausIslandShadowPad);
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
        CGFloat initW = 88.0, initH = 79.0;
        KlausCompanionPanel *p = [[KlausCompanionPanel alloc] initWithContentRect:NSMakeRect(0, 0, initW + pad * 2.0, initH + pad * 2.0)
            styleMask:(NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel)
            backing:NSBackingStoreBuffered defer:NO];
        ConfigureNonActivatingPanel(p, NO, captureVisible);
        // Let WindowServer hide this utility with Mission Control, including
        // overview transitions that do not actually change the active Space.
        p.collectionBehavior = (p.collectionBehavior & ~NSWindowCollectionBehaviorStationary) | NSWindowCollectionBehaviorTransient;
        p.hasShadow = NO;

        KlausIslandRootView *root = [[KlausIslandRootView alloc] initWithFrame:p.contentView.bounds];
        root.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        root.wantsLayer = YES;
        root.layerContentsRedrawPolicy = NSViewLayerContentsRedrawNever;
        root.layer.backgroundColor = [NSColor clearColor].CGColor;
        root.layer.masksToBounds = NO;
        p.movable = NO;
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

        p.delegate = self;
        self.islandPanel = p;
        self.islandRootView = root;
        self.islandShadowLayer = shadowLayer;
        self.islandClipLayer = clipLayer;
        self.islandTintLayer = tintLayer;
        self.islandBorderLayer = borderLayer;
        self.islandContainer = box;
        self.islandHaloView = halo;
    } else {
        self.islandPanel.sharingType = captureVisible ? NSWindowSharingReadOnly : NSWindowSharingNone;
    }
}

- (void)ensureIslandControls {
    if (self.islandMicBtn) return;
    NSView *box = self.islandContainer;
    self.islandMicBtn = [[KlausIconButton alloc] initWithIcon:KlausIconMic target:self action:@selector(onIslandMicClicked:)];
    self.islandStopBtn = [[KlausIconButton alloc] initWithIcon:KlausIconStop target:self action:@selector(onIslandStopClicked:)];
    self.islandCloseBtn = [[KlausIconButton alloc] initWithIcon:KlausIconClose target:self action:@selector(onIslandCloseClicked:)];
    [box addSubview:self.islandMicBtn];
    [box addSubview:self.islandStopBtn];
    [self.islandRootView addSubview:self.islandCloseBtn];
    self.islandComposerBox = [[NSView alloc] initWithFrame:NSZeroRect];
    [box addSubview:self.islandComposerBox];
    self.islandLabel = [KlausTextView labelWithString:@""];
    self.islandLabel.font = [NSFont systemFontOfSize:12 weight:NSFontWeightMedium];
    self.networkIcon = [[KlausIconButton alloc] initWithIcon:KlausIconNetwork target:nil action:nil];
    [self.networkIcon setAccessibilityElement:NO];
    [self.islandLabel addSubview:self.networkIcon];
    self.islandLabel.alignmentMode = kCAAlignmentCenter;
    [self.islandRootView addSubview:self.islandLabel];
    NSMutableArray *dots = [NSMutableArray array];
    for (NSInteger i = 0; i < 4; ++i) {
        CALayer *dot = [CALayer layer];
        dot.cornerRadius = 0.9;
        [box.layer addSublayer:dot];
        [dots addObject:dot];
    }
    self.inputDots = dots;
}

- (void)closeIslandContextMenu {
    if (self.contextMenuLocalMonitor) {
        [NSEvent removeMonitor:self.contextMenuLocalMonitor];
        self.contextMenuLocalMonitor = nil;
    }
    if (self.contextMenuGlobalMonitor) {
        [NSEvent removeMonitor:self.contextMenuGlobalMonitor];
        self.contextMenuGlobalMonitor = nil;
    }
    if (self.contextMenuPanel && self.contextMenuPanel.isVisible) {
        [self.contextMenuPanel orderOut:nil];
    }
    [CATransaction flush];
    malloc_zone_pressure_relief(NULL, 0);
}

- (NSArray<NSDictionary *> *)buildIslandContextMenuItems {
    KlausIslandRootView *root = self.islandRootView;
    BOOL zh = root.chinese;
    NSMutableArray<NSDictionary *> *items = [NSMutableArray array];
    if (root.listening) {
        [items addObject:@{@"kind": @"item", @"action": @"muteMicrophone", @"title": zh ? @"关闭麦克风" : @"Mute microphone"}];
    } else {
        [items addObject:@{@"kind": @"item", @"action": @"unmuteMicrophone", @"title": zh ? @"打开麦克风" : @"Unmute microphone"}];
    }
    if (root.canPause) {
        if (root.paused) {
            [items addObject:@{@"kind": @"item", @"action": @"resume", @"title": zh ? @"继续" : @"Resume"}];
        } else {
            [items addObject:@{@"kind": @"item", @"action": @"pause", @"title": zh ? @"暂停" : @"Pause"}];
        }
    }
    if (root.canUndo) {
        [items addObject:@{@"kind": @"item", @"action": @"undo", @"title": zh ? @"撤销上一步" : @"Undo last action"}];
    }
    [items addObject:@{@"kind": @"separator"}];
    [items addObject:@{@"kind": @"header", @"title": zh ? @"速度" : @"Speed"}];
    NSArray<NSString *> *titles = zh ? @[@"稳妥", @"均衡", @"快速"] : @[@"Deliberate", @"Balanced", @"Fast"];
    NSArray<NSString *> *speeds = @[@"deliberate", @"balanced", @"fast"];
    for (NSUInteger i = 0; i < titles.count; i++) {
        NSString *spd = speeds[i];
        [items addObject:@{
            @"kind": @"item",
            @"action": @"setSpeed",
            @"speed": spd,
            @"title": titles[i],
            @"checked": @([root.speed isEqualToString:spd]),
        }];
    }
    [items addObject:@{@"kind": @"separator"}];
    [items addObject:@{
        @"kind": @"item",
        @"action": @"togglePlayback",
        @"title": zh ? @"朗读回复" : @"Read replies aloud",
        @"checked": @(root.spoken),
    }];
    return items;
}

- (void)dispatchContextMenuSelection:(NSDictionary *)chosen {
    NSString *action = chosen[@"action"];
    NSString *speed = chosen[@"speed"];
    [self closeIslandContextMenu];
    if (!action.length) return;
    if ([action isEqualToString:@"setSpeed"] && speed.length) {
        EmitOverlayEvent(@{
            @"event": @"overlayAction",
            @"surface": @"companionIsland",
            @"action": @"setSpeed",
            @"companionModelSpeed": speed,
        });
    } else {
        EmitOverlayEvent(@{
            @"event": @"overlayAction",
            @"surface": @"companionIsland",
            @"action": action,
        });
    }
}

- (void)showIslandContextMenuAtScreenPoint:(NSPoint)screenPt {
    [self closeIslandContextMenu];
    if (!self.islandPanel || !self.islandRootView) return;
    NSArray<NSDictionary *> *items = [self buildIslandContextMenuItems];
    CGFloat menuW = self.islandRootView.chinese ? 164.0 : 188.0;
    CGFloat menuH = 10.0;
    for (NSDictionary *item in items) {
        NSString *kind = item[@"kind"];
        menuH += [kind isEqualToString:@"separator"] ? 9.0 : ([kind isEqualToString:@"header"] ? 20.0 : 25.0);
    }
    const CGFloat pad = 12.0;
    NSScreen *scr = self.islandPanel.screen ?: PrimaryGlobalScreen();
    NSRect wa = scr ? scr.visibleFrame : NSMakeRect(0, 0, 1440, 900);
    CGFloat x = fmax(NSMinX(wa) + 8.0, fmin(NSMaxX(wa) - menuW - 8.0, round(screenPt.x)));
    CGFloat y = fmax(NSMinY(wa) + 8.0, fmin(NSMaxY(wa) - menuH - 8.0, round(screenPt.y - menuH)));
    NSRect frame = NSMakeRect(x - pad, y - pad, menuW + pad * 2.0, menuH + pad * 2.0);

    BOOL captureVisible = (self.islandPanel.sharingType == NSWindowSharingReadOnly);
    NSPanel *panel = self.contextMenuPanel;
    KlausContextMenuView *view = self.contextMenuView;
    __weak typeof(self) weakSelf = self;
    if (!panel || !view) {
        panel = [[NSPanel alloc] initWithContentRect:frame
            styleMask:(NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel)
            backing:NSBackingStoreBuffered defer:YES];
        panel.releasedWhenClosed = NO;
        ConfigureNonActivatingPanel(panel, NO, captureVisible);
        panel.hasShadow = NO;
        NSView *host = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, frame.size.width, frame.size.height)];
        host.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        host.wantsLayer = YES;
        host.layerContentsRedrawPolicy = NSViewLayerContentsRedrawNever;
        host.layer.backgroundColor = [NSColor clearColor].CGColor;
        host.layer.masksToBounds = NO;

        CALayer *shadowLayer = [CALayer layer];
        shadowLayer.name = @"menuShadow";
        shadowLayer.shadowColor = [NSColor blackColor].CGColor;
        shadowLayer.shadowOpacity = 0.28f;
        shadowLayer.shadowRadius = 9.0;
        shadowLayer.shadowOffset = CGSizeMake(0.0, -3.0);
        [host.layer addSublayer:shadowLayer];

        view = [[KlausContextMenuView alloc] initWithFrame:NSMakeRect(pad, pad, menuW, menuH)];
        view.onSelect = ^(NSDictionary *chosen) {
            [weakSelf dispatchContextMenuSelection:chosen];
        };
        [host addSubview:view];
        panel.contentView = host;
        self.contextMenuPanel = panel;
        self.contextMenuView = view;
    } else {
        ConfigureNonActivatingPanel(panel, NO, captureVisible);
        panel.hasShadow = NO;
        [panel setFrame:frame display:NO];
        view.frame = NSMakeRect(pad, pad, menuW, menuH);
    }
    for (CALayer *sub in panel.contentView.layer.sublayers) {
        if ([sub.name isEqualToString:@"menuShadow"]) {
            [CATransaction begin];
            [CATransaction setDisableActions:YES];
            sub.frame = CGRectMake(pad, pad, menuW, menuH);
            CGPathRef sp = CGPathCreateWithRoundedRect(CGRectMake(0, 0, menuW, menuH), 11.0, 11.0, NULL);
            sub.shadowPath = sp;
            CGPathRelease(sp);
            [CATransaction commit];
            break;
        }
    }
    panel.level = self.islandPanel.level + 1;
    view.darkTheme = self.islandDarkTheme;
    view.items = items;
    [panel orderFrontRegardless];

    NSEventMask dismissMask = NSEventMaskLeftMouseDown | NSEventMaskRightMouseDown | NSEventMaskOtherMouseDown | NSEventMaskKeyDown;
    self.contextMenuLocalMonitor = [NSEvent addLocalMonitorForEventsMatchingMask:dismissMask handler:^NSEvent * _Nullable(NSEvent *ev) {
        __strong typeof(weakSelf) strongSelf = weakSelf;
        if (!strongSelf || !strongSelf.contextMenuPanel) return ev;
        if (ev.type == NSEventTypeKeyDown) {
            if (ev.keyCode == 53) {
                [strongSelf closeIslandContextMenu];
                return nil;
            }
            return ev;
        }
        if (ev.window != strongSelf.contextMenuPanel) {
            [strongSelf closeIslandContextMenu];
        }
        return ev;
    }];
    NSEventMask globalDismissMask = NSEventMaskLeftMouseDown | NSEventMaskRightMouseDown | NSEventMaskOtherMouseDown;
    self.contextMenuGlobalMonitor = [NSEvent addGlobalMonitorForEventsMatchingMask:globalDismissMask handler:^(NSEvent *ev) {
        (void)ev;
        __strong typeof(weakSelf) strongSelf = weakSelf;
        if (!strongSelf || !strongSelf.contextMenuPanel) return;
        [strongSelf closeIslandContextMenu];
    }];
}

- (void)updateInputLevel:(NSArray<NSNumber *> *)bars {
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    CGFloat width = NSWidth(self.islandContainer.bounds);
    for (NSUInteger i = 0; i < self.inputDots.count; ++i) {
        CALayer *dot = self.inputDots[i];
        dot.hidden = !self.islandRootView.listening;
        CGFloat level = bars.count >= 4 ? bars[bars.count - 4 + i].doubleValue : 0;
        CGFloat height = 3 + (self.reducedMotion ? 0 : 10 * fmin(1, fmax(0, level)));
        dot.frame = CGRectMake(width - 55 + i * 4, 18 - height * .5, 1.8, height);
        dot.backgroundColor = (self.islandDarkTheme ? NSColor.whiteColor : NSColor.blackColor).CGColor;
    }
    [CATransaction commit];
}

- (void)showAnswer:(NSString *)text onScreen:(NSScreen *)screen {
    if ([self.lastAnswer isEqualToString:text]) return;
    self.lastAnswer = text;
    [self.answerExpiry invalidate];
    self.answerExpiry = nil;
    if (!text.length) {
        [self.answerPanel close];
        self.answerPanel = nil;
        return;
    }
    if (!self.answerPanel) {
        NSPanel *panel = [[NSPanel alloc] initWithContentRect:NSMakeRect(0, 0, 300, 72)
            styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel
            backing:NSBackingStoreBuffered defer:NO];
        panel.releasedWhenClosed = NO;
        ConfigureNonActivatingPanel(panel, YES, self.islandPanel.sharingType == NSWindowSharingReadOnly);
        panel.collectionBehavior = (panel.collectionBehavior & ~NSWindowCollectionBehaviorStationary) | NSWindowCollectionBehaviorTransient;
        panel.contentView.wantsLayer = YES;
        panel.contentView.layer.cornerRadius = 19;
        panel.contentView.layer.cornerCurve = kCACornerCurveContinuous;
        panel.contentView.layer.masksToBounds = YES;
        panel.contentView.layer.backgroundColor = NSColor.blackColor.CGColor;
        self.answerPanel = panel;
    }
    NSRect safe = screen.visibleFrame;
    CGFloat limit = MIN(368, NSWidth(safe) * 0.42);
    NSFont *font = [NSFont fontWithName:@"PingFangSC-Medium" size:19] ?: [NSFont systemFontOfSize:19 weight:NSFontWeightMedium];
    NSAttributedString *body = [[NSAttributedString alloc] initWithString:text attributes:@{NSFontAttributeName:font}];
    CTTypesetterRef typesetter = CTTypesetterCreateWithAttributedString((__bridge CFAttributedStringRef)body);
    CGFloat width = 0;
    NSMutableArray<KlausTextView *> *lines = [NSMutableArray array];
    for (NSUInteger index = 0; index < text.length && lines.count < 6;) {
        CFIndex length = CTTypesetterSuggestLineBreak(typesetter, index, limit);
        if (length <= 0) break;
        NSString *line = [[text substringWithRange:NSMakeRange(index, length)]
            stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
        index += length;
        if (lines.count == 5 && index < text.length) line = [line stringByAppendingString:@"…"];
        KlausTextView *label = [KlausTextView labelWithString:line];
        label.font = font;
        width = MAX(width, ceil(KlausMeasureCoreTextWidth(line, font)) + 1);
        [lines addObject:label];
    }
    CFRelease(typesetter);
    width = MIN(limit, width);
    CGFloat height = lines.count * 31 + 11;
    NSRect frame = NSMakeRect(round(NSMaxX(safe) - NSWidth(safe) / 12 - width - 28),
                              round(NSMaxY(safe) - NSHeight(safe) * 0.08 - height), width + 28, height);
    [self.answerPanel setFrame:frame display:NO];
    for (NSUInteger i = 0; i < lines.count; ++i) {
        lines[i].frame = CGRectMake(13, height - 33.5 - i * 31, width, 25);
    }
    self.answerPanel.contentView.subviews = lines;
    KlausShowOverlayPanel(self.answerPanel, YES);
    __weak KlausOverlayManager *weak = self;
    self.answerExpiry = [NSTimer scheduledTimerWithTimeInterval:MAX(7, MIN(20, text.length * .15)) repeats:NO block:^(NSTimer *timer) {
        if (weak.answerExpiry != timer) return;
        [weak.answerPanel close];
        weak.answerPanel = nil;
        weak.answerExpiry = nil;
    }];
}

- (NSDictionary *)handleCompanionIsland:(NSDictionary *)args {
    if ([args[@"answerOnly"] boolValue]) {
        BOOL visible = self.islandActive && self.islandPanel.isVisible && !self.receiptActive;
        if (visible && [args[@"replyText"] isKindOfClass:NSString.class]) {
            self.islandReplyText = args[@"replyText"];
            [self showAnswer:self.islandReplyText onScreen:self.islandPanel.screen ?: PrimaryGlobalScreen()];
        }
        return @{@"ok": @YES, @"visible": @(visible),
                 @"answerWindowNumber": @(self.answerPanel.isVisible ? self.answerPanel.windowNumber : 0)};
    }
    if ([args[@"meterOnly"] boolValue]) {
        BOOL visible = self.islandActive && self.islandPanel.isVisible && !self.receiptActive;
        if (visible && self.islandRootView.listening && [args[@"bars"] isKindOfClass:NSArray.class]) {
            [self updateInputLevel:args[@"bars"]];
        }
        return @{@"ok": @YES, @"visible": @(visible)};
    }
    // Exercise the same input and action handlers as the panel.
    if ([args[@"testButtonAction"] isKindOfClass:NSString.class]) {
        NSString *act = args[@"testButtonAction"];
        if ([act isEqualToString:@"receipt"] && self.receiptActive) {
            // Exercise AppKit hit testing without posting input to other applications.
            NSRect bounds = self.islandPanel.contentView.bounds;
            NSPoint center = NSMakePoint(NSMidX(bounds), NSMidY(bounds));
            NSView *hit = [self.islandPanel.contentView hitTest:center];
            for (NSView *label in @[self.receiptTitle, self.receiptBody]) {
                NSPoint point = [label convertPoint:NSMakePoint(8, NSMidY(label.bounds)) toView:nil];
                if ([self.islandPanel.contentView hitTest:point] != hit) return @{@"ok": @NO};
            }
            for (NSNumber *type in @[@(NSEventTypeLeftMouseDown), @(NSEventTypeLeftMouseUp)]) {
                NSEvent *event = [NSEvent mouseEventWithType:type.unsignedIntegerValue location:center modifierFlags:0
                    timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:self.islandPanel.windowNumber
                    context:nil eventNumber:0 clickCount:1 pressure:1];
                [self.islandPanel sendEvent:event];
            }
            return @{@"ok": hit == self.islandHaloView ? @YES : @NO, @"height": @(NSHeight(bounds))};
        }
        if ([act isEqualToString:@"pause"] || [act isEqualToString:@"resume"]) [self onIslandPauseClicked:nil];
        else if ([act isEqualToString:@"stop"]) [self onIslandStopClicked:self.islandStopBtn];
        else if ([act isEqualToString:@"hangup"]) EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"companionIsland", @"action": @"hangup"});
        else if ([act isEqualToString:@"toggleMute"]) [self onIslandMicClicked:self.islandMicBtn];
        else if ([act isEqualToString:@"close"]) [self onIslandCloseClicked:self.islandCloseBtn];
        else if ([act isEqualToString:@"send"]) [self onIslandSendClicked:nil];
        else if ([act isEqualToString:@"undo"]) [self onIslandUndoClicked:nil];
        else if ([act isEqualToString:@"dismissReply"]) [self onIslandDismissReplyClicked:nil];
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

    BOOL visible = args[@"visible"] ? [args[@"visible"] boolValue] : YES;
    if (!visible) {
        [self resignIslandTextFieldRestoreFocus:YES];
        [self showAnswer:@"" onScreen:PrimaryGlobalScreen()];
        if (self.receiptActive) [self handleReceiptCard:@{@"visible": @NO}];
        [self finishFlight];
        if (self.islandActive && [args[@"dockFlight"] boolValue] && !self.reducedMotion && !EffectiveReducedMotion(nil) && !self.pointerPassthroughDepth) {
            [self startFlightOpening:NO];
            self.islandActive = self.islandAnimating = NO;
            atomic_store(&gIslandVisibleAtomic, NO);
            return @{@"ok": @YES, @"visible": @NO, @"sharingNone": @YES};
        }
        KlausHideOverlayPanel(self.islandPanel);
        KlausSetBackdropActive(self.islandBackdropLayer, NO, 0.0);
        if (self.islandPublicGlassView) {
            self.islandPublicGlassView.hidden = YES;
            if ([self.islandPublicGlassView isKindOfClass:NSVisualEffectView.class]) {
                ((NSVisualEffectView *)self.islandPublicGlassView).maskImage = nil;
            }
        }
        [self.islandHaloView releaseDrawableBacking];
        self.islandContainer.hidden = YES;
        self.islandHaloView.submitPulse = 0;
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

    // Compact idle telemetry can arrive several times per second while the receipt owns the panel.
    if (self.receiptActive && [args[@"form"] isEqual:@"collapsed"] && ![args[@"submitPulse"] boolValue]) {
        return @{@"ok": @YES, @"visible": @YES, @"windowNumber": @(self.islandPanel.windowNumber)};
    }
    if (self.receiptActive || self.receiptOverlayView) {
        self.receiptDismissGen += 1;
        self.receiptOverlayView.hidden = YES;
        self.receiptActive = NO;
    }
    if (!self.islandActive) [self finishFlight];
    [self ensureIslandPanelWithCaptureVisible:YES];
    self.islandHaloView.receiptMode = NO;
    self.islandContainer.hidden = NO;

    NSString *form = [args[@"form"] isKindOfClass:NSString.class] ? args[@"form"] : @"collapsed";
    NSString *phase = [args[@"phase"] isKindOfClass:NSString.class]
        ? args[@"phase"]
        : (self.islandPhase.length ? self.islandPhase : @"controlling");
    self.islandPhase = phase;
    NSString *labelText = [args[@"label"] isKindOfClass:NSString.class] ? args[@"label"] : @"Screen Companion";

    BOOL zh = NO;
    if ([args[@"language"] isKindOfClass:NSString.class]) {
        zh = [args[@"language"] isEqualToString:@"zh"];
    } else if (self.islandLang.length > 0 && ![args[@"label"] isKindOfClass:NSString.class]) {
        zh = [self.islandLang isEqualToString:@"zh"];
    } else {
        for (NSUInteger i = 0; i < labelText.length; i++) {
            if ([labelText characterAtIndex:i] >= 0x4E00) { zh = YES; break; }
        }
    }
    self.islandLang = zh ? @"zh" : @"en";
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
    self.islandCanUndo = [args[@"canUndo"] isKindOfClass:NSNumber.class] ? [args[@"canUndo"] boolValue] : NO;

    [self ensureIslandControls];
    BOOL starting = [args[@"starting"] boolValue];
    NSString *status = zh ? @"就绪" : @"Ready";
    if ([args[@"slowConnection"] boolValue]) status = zh ? @"连接较慢" : @"Slow connection";
    else if (starting || [args[@"connecting"] boolValue]) status = zh ? @"连接中" : @"Connecting";
    else if ([phase isEqual:@"paused"]) status = zh ? @"已暂停" : @"Paused";
    else if ([phase isEqual:@"thinking"] || [phase isEqual:@"controlling"]) status = zh ? @"处理中" : @"Working";
    else if (self.islandMuted) status = zh ? @"已静音" : @"Muted";
    else if (self.islandVoiceActive) status = zh ? @"聆听中" : @"Listening";
    BOOL slow = [args[@"slowConnection"] boolValue];
    CGFloat extra = slow ? 32 : 0;
    CGFloat w = 240, h = 36, surfaceHeight = h + extra, cornerR = h / 2;
    CGFloat pad = kKlausIslandShadowPad;
    CGFloat winW = w + pad * 2.0;
    CGFloat winH = surfaceHeight + pad * 2.0;

    NSScreen *scr = self.islandActive ? self.islandPanel.screen : nil;
    if (!scr) {
        for (NSScreen *candidate in NSScreen.screens) {
            if (NSPointInRect(NSEvent.mouseLocation, candidate.frame)) { scr = candidate; break; }
        }
    }
    if (!scr) scr = PrimaryGlobalScreen();
    NSRect wa = scr ? scr.visibleFrame : NSMakeRect(0, 0, 1440, 900);
    CGFloat x = NSMidX(wa) - w / 2;
    CGFloat y = NSMaxY(wa) - surfaceHeight - 12;

    BOOL wantAnimate = [args[@"animate"] isKindOfClass:NSNumber.class] ? [args[@"animate"] boolValue] : NO;
    NSRect targetWinRect = NSMakeRect(round(x - pad), round(y - pad), winW, winH);
    BOOL sizeChanged = !NSEqualSizes(self.islandPanel.frame.size, targetWinRect.size);
    if (self.flightStarted && (sizeChanged || reduced || !NSEqualPoints(self.flightHome, targetWinRect.origin))) [self finishFlight];
    if (!sizeChanged && !self.flightStarted && wantAnimate && !reduced && self.islandActive && !NSEqualRects(self.islandPanel.frame, targetWinRect)) {
        [NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
            ctx.duration = 0.18;
            ctx.timingFunction = [CAMediaTimingFunction functionWithControlPoints:0.22f :1.0f :0.36f :1.0f];
            [[self.islandPanel animator] setFrame:targetWinRect display:NO];
        } completionHandler:nil];
    } else {
        if (!self.flightStarted && !NSEqualRects(self.islandPanel.frame, targetWinRect)) {
            [self.islandPanel setFrame:targetWinRect display:NO];
        }
    }
    if (sizeChanged) {
        malloc_zone_pressure_relief(NULL, 0);
    }

    // Prefer the system glass view. Earlier releases use a backdrop or visual effect.
    CGRect innerRect = CGRectMake(pad, pad + extra, w, h);
    NSRect innerNsRect = innerRect;
    NSString *forceGlass = [args[@"forceGlassFallback"] isKindOfClass:NSString.class] ? args[@"forceGlassFallback"] : nil;
    BOOL usePublicFallback = forceGlass.length ? ![forceGlass isEqualToString:@"backdrop"]
        : NSClassFromString(@"NSGlassEffectView") != Nil;
    BOOL blurApplied = NO;
    NSString *blurEngine = @"NSVisualEffectView";

    if (!usePublicFallback && !self.islandBackdropLayer) {
        self.islandBackdropLayer = KlausCreateBackdropLayer(CGRectMake(0, 0, w, h), cornerR);
        if (self.islandBackdropLayer) {
            [self.islandClipLayer insertSublayer:self.islandBackdropLayer below:self.islandTintLayer];
        }
    }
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
            [CATransaction begin];
            [CATransaction setDisableActions:YES];
            self.islandPublicGlassView.frame = innerNsRect;
            self.islandPublicGlassView.hidden = NO;
            self.islandPublicGlassView.appearance = [NSAppearance appearanceNamed:(dark ? NSAppearanceNameDarkAqua : NSAppearanceNameAqua)];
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
            [CATransaction commit];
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
            vev.appearance = [NSAppearance appearanceNamed:(dark ? NSAppearanceNameDarkAqua : NSAppearanceNameAqua)];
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
        self.islandBorderLayer.borderWidth = 0;
        self.islandBorderLayer.borderColor = (dark
            ? [NSColor colorWithWhite:1.0 alpha:0.18]
            : [NSColor colorWithWhite:1.0 alpha:0.82]).CGColor;
        // System glass can adapt its brightness when the panel returns from a
        // receipt. Keep the theme's foreground legible over either public material.
        if (!usingBackdropLayer) {
            self.islandBorderLayer.backgroundColor = (dark
                ? [NSColor colorWithRed:0.06 green:0.08 blue:0.12 alpha:0.48]
                : [NSColor colorWithRed:0.98 green:0.985 blue:1.0 alpha:0.59]).CGColor;
        } else {
            self.islandBorderLayer.backgroundColor = [NSColor clearColor].CGColor;
        }
    }
    [CATransaction commit];

    if (!NSEqualRects(self.islandContainer.frame, innerNsRect)) {
        self.islandContainer.frame = innerNsRect;
    }

    self.islandHaloView.hidden = YES;
    [self.islandHaloView releaseDrawableBacking];
    self.islandHaloView.submitPulse = 0;
    KlausIslandRootView *root = self.islandRootView;
    __weak typeof(self) weakSelf = self;
    root.onRequestContextMenu = ^(NSPoint screenPt) {
        [weakSelf showIslandContextMenuAtScreenPoint:screenPt];
    };
    root.chinese = zh;
    root.spoken = [args[@"spoken"] boolValue];
    root.speed = [args[@"companionModelSpeed"] isKindOfClass:NSString.class] ? args[@"companionModelSpeed"] : @"balanced";
    BOOL isConnecting = starting || [args[@"connecting"] boolValue];
    root.listening = self.islandVoiceActive && !self.islandMuted && !isConnecting;
    root.canPause = self.islandCanPause;
    root.paused = [phase isEqualToString:@"paused"];
    root.canUndo = self.islandCanUndo;
    BOOL busy = root.listening || isConnecting || root.paused
        || [phase isEqual:@"thinking"] || [phase isEqual:@"controlling"];
    self.islandPlaceholder = root.listening ? (zh ? @"说话或打字" : @"Talk or type")
        : (isConnecting ? (zh ? @"正在连接…" : @"Connecting…")
            : (zh ? @"控制电脑" : @"Control computer"));
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    self.islandMicBtn.hidden = busy;
    self.islandStopBtn.hidden = !busy;
    self.islandCloseBtn.hidden = NO;
    self.islandCloseBtn.frame = NSMakeRect(pad - 5, pad + extra + h - 15, 20, 20);
    self.islandStopBtn.frame = NSMakeRect(w - 30, 6, 24, 24);
    self.islandMicBtn.frame = NSMakeRect(w - 32, 4, 28, 28);
    [self.islandCloseBtn setAccessibilityLabel:zh ? @"关闭" : @"Close"];
    [self.islandStopBtn setAccessibilityLabel:zh ? @"停止" : @"Stop"];
    [self.islandMicBtn setAccessibilityLabel:zh ? @"打开麦克风" : @"Unmute microphone"];
    for (KlausIconButton *button in @[self.islandMicBtn, self.islandStopBtn, self.islandCloseBtn]) {
        [button applyThemeDark:dark];
        [button displayIfNeeded];
    }
    self.islandLabel.hidden = !slow;
    if (slow) {
        CGFloat noticeWidth = zh ? 92 : 132;
        self.islandLabel.frame = NSMakeRect(pad + (w - noticeWidth) / 2, pad, noticeWidth, 26);
        self.islandLabel.textLayer.frame = NSMakeRect(21, 5, noticeWidth - 27, 16);
        self.networkIcon.frame = NSMakeRect(5, 5, 16, 16);
        [self.networkIcon applyThemeDark:dark];
        self.islandLabel.textColor = dark ? NSColor.whiteColor : NSColor.blackColor;
        self.islandLabel.stringValue = status;
        self.islandLabel.layer.backgroundColor = [NSColor colorWithWhite:dark ? .12 : .90 alpha:.92].CGColor;
        self.islandLabel.layer.cornerRadius = 13;
        self.islandLabel.layer.masksToBounds = YES;
    }
    self.islandComposerBox.frame = NSMakeRect(14, 7, w - (root.listening ? 76 : 49), 22);
    [self ensureIslandTextField];
    self.islandTextField.frame = self.islandComposerBox.bounds;
    [self refreshIslandDraftDisplay];
    [self updateInputLevel:args[@"bars"]];
    [CATransaction commit];
    [self showAnswer:self.islandReplyText ?: @"" onScreen:scr];
    if (self.pointerPassthroughDepth > 0) {
        // Preserve active atomic pointer passthrough (ignoresMouseEvents=YES, alphaValue=0.15)
        // when a concurrent status refresh arrives mid-click or mid-drag (D2-FIX-05).
        self.passthroughSavedIgnoresMouse = NO;
        self.passthroughSavedAlpha = 1.0;
        [self.islandPanel orderFrontRegardless];
    } else {
        KlausShowOverlayPanel(self.islandPanel, self.flightStarted > 0);
        if (!self.islandActive && !reduced && !starting && [args[@"dockFlight"] boolValue]) [self startFlightOpening:YES];
    }
    self.islandActive = YES;
    atomic_store(&gIslandVisibleAtomic, YES);
    self.islandAnimating = NO;
    [self updateDisplayLinkState];

    if ([args[@"focusInput"] boolValue]) {
        [self focusIslandTextField];
    }
    if ([args[@"testContextMenu"] isKindOfClass:NSString.class]) {
        NSString *menuCmd = args[@"testContextMenu"];
        if ([menuCmd isEqualToString:@"open"]) {
            NSRect panelFrame = self.islandPanel.frame;
            [self showIslandContextMenuAtScreenPoint:NSMakePoint(NSMidX(panelFrame), NSMinY(panelFrame) + 12.0)];
        } else if ([menuCmd isEqualToString:@"close"]) {
            [self closeIslandContextMenu];
        } else if ([menuCmd hasPrefix:@"select:"]) {
            NSString *targetAction = [menuCmd substringFromIndex:7];
            for (NSDictionary *item in [self buildIslandContextMenuItems]) {
                if ([item[@"kind"] isEqualToString:@"item"] && [item[@"action"] isEqualToString:targetAction]) {
                    [self dispatchContextMenuSelection:item];
                    break;
                }
            }
        } else if ([menuCmd hasPrefix:@"speed:"]) {
            NSString *targetSpeed = [menuCmd substringFromIndex:6];
            for (NSDictionary *item in [self buildIslandContextMenuItems]) {
                if ([item[@"kind"] isEqualToString:@"item"] && [item[@"speed"] isEqualToString:targetSpeed]) {
                    [self dispatchContextMenuSelection:item];
                    break;
                }
            }
        }
    }
    if (!self.islandAnimating && !self.guideActive && !self.pointerActive) {
        [loadedMetal releaseIdlePipelines];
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
        @"status": status,
        @"placeholder": self.islandPlaceholder,
        @"listening": @(root.listening),
        @"showsStop": @(busy),
        @"showsNotice": @(slow),
        @"answerWindowNumber": @(self.answerPanel.isVisible ? self.answerPanel.windowNumber : 0),
        @"contextMenuVisible": (self.contextMenuPanel != nil && self.contextMenuPanel.isVisible) ? @YES : @NO,
        @"contextMenuWindowNumber": @(self.contextMenuPanel ? self.contextMenuPanel.windowNumber : 0),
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

static CGFloat KlausReceiptBodyHeight(NSString *text, NSFont *font, CGFloat width) {
    // Keep short receipts on the same lightweight measurement path as the composer.
    if ([text rangeOfCharacterFromSet:NSCharacterSet.newlineCharacterSet].location == NSNotFound &&
        KlausMeasureCoreTextWidth(text, font) <= width) return 18.0;
    NSAttributedString *body = [[NSAttributedString alloc] initWithString:text
        attributes:@{(__bridge id)kCTFontAttributeName: font}];
    CTTypesetterRef typesetter = CTTypesetterCreateWithAttributedString((__bridge CFAttributedStringRef)body);
    if (!typesetter) return 54.0;
    CFIndex offset = 0;
    NSInteger lines = 0;
    while (offset < (CFIndex)text.length && lines < 3) {
        CFIndex count = CTTypesetterSuggestLineBreak(typesetter, offset, width);
        if (count <= 0) break;
        offset += count;
        lines++;
    }
    CFRelease(typesetter);
    return 18.0 * MAX(1, lines);
}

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
    self.islandCloseBtn.hidden = YES;
    self.islandLabel.hidden = YES;
    self.islandHaloView.hidden = NO;
    self.islandContainer.hidden = YES;
    [self finishFlight];
    self.islandActive = NO;
    self.islandAnimating = NO;
    atomic_store(&gIslandVisibleAtomic, NO);

    if (!self.receiptOverlayView) {
        NSView *ro = [[KlausReceiptLabels alloc] initWithFrame:NSZeroRect];
        ro.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        ro.wantsLayer = YES;
        ro.layer.backgroundColor = [NSColor clearColor].CGColor;
        [self.islandPanel.contentView addSubview:ro];

        KlausTextView *t = [KlausTextView labelWithString:@"Task Completed"];
        t.font = KlausTitleFont();
        [ro addSubview:t];

        KlausTextView *b = [KlausTextView labelWithString:@""];
        b.wrapped = YES;
        b.font = KlausBodyFont();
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
    NSString *summary = [args[@"summary"] isKindOfClass:NSString.class] ? args[@"summary"] : @"";
    CGFloat w = 380.0, textInset = 32.0, textWidth = w - 2 * textInset;
    CGFloat bodyHeight = KlausReceiptBodyHeight(summary, self.receiptBody.font, textWidth);
    CGFloat h = 70.0 + bodyHeight;
    CGFloat x = NSMinX(wa) + (NSWidth(wa) - w) * 0.5;
    CGFloat y = NSMaxY(wa) - h - 78.0;
    NSRect receiptTarget = NSMakeRect(x, y, w, h);
    // Replace any in-flight island resize on the same animator. A direct
    // setFrame alone lets its next tick crop the receipt back to the header.
    [NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
        ctx.duration = 0;
        [[self.islandPanel animator] setFrame:receiptTarget display:NO];
    } completionHandler:nil];
    NSRect rvBounds = NSMakeRect(0, 0, w, h);
    self.islandHaloView.frame = rvBounds;
    self.receiptOverlayView.frame = rvBounds;
    self.receiptTitle.frame = NSMakeRect(textInset, h - 42, textWidth, 20);
    self.receiptBody.frame = NSMakeRect(textInset, 22, textWidth, bodyHeight);
    self.islandHaloView.receiptMode = YES;
    self.islandHaloView.glassBackdrop = NO;
    self.islandHaloView.darkTheme = dark;
    self.islandHaloView.reducedMotion = reduced;
    float fold = [args[@"foldProgress"] isKindOfClass:NSNumber.class] ? [args[@"foldProgress"] floatValue] : 1.0f;
    self.islandHaloView.targetFoldProgress = fold;
    self.islandHaloView.foldProgress = reduced ? fold : ([args[@"animate"] boolValue] ? 0.12f : fold);
    self.receiptTitle.stringValue = [args[@"title"] isKindOfClass:NSString.class] ? args[@"title"] : @"Completed · 4 steps (1.2s)";
    self.receiptBody.stringValue = summary;
    self.receiptTitle.textColor = dark ? [NSColor colorWithWhite:0.96 alpha:1.0] : [NSColor colorWithWhite:0.12 alpha:1.0];
    self.receiptBody.textColor = dark ? [NSColor colorWithWhite:0.78 alpha:1.0] : [NSColor colorWithWhite:0.30 alpha:1.0];

    KlausShowOverlayPanel(self.islandPanel, NO);
    self.receiptActive = YES;
    [self.islandHaloView drawNow];
    [self updateDisplayLinkState];
    if (![self needsAnimationTick] && !self.guideActive && !self.pointerActive) {
        [loadedMetal releaseIdlePipelines];
        malloc_zone_pressure_relief(NULL, 0);
    }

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

- (void)stopGuideWindowTrackingTimer {
    if (self.guideWindowTrackTimer) {
        [self.guideWindowTrackTimer invalidate];
        self.guideWindowTrackTimer = nil;
    }
}

- (void)stopGuideHoverMonitors {
    if (self.guideHoverGlobalMonitor) {
        [NSEvent removeMonitor:self.guideHoverGlobalMonitor];
        self.guideHoverGlobalMonitor = nil;
    }
    if (self.guideHoverLocalMonitor) {
        [NSEvent removeMonitor:self.guideHoverLocalMonitor];
        self.guideHoverLocalMonitor = nil;
    }
    if (self.guideClickGlobalMonitor) {
        [NSEvent removeMonitor:self.guideClickGlobalMonitor];
        self.guideClickGlobalMonitor = nil;
    }
    if (self.guideClickLocalMonitor) {
        [NSEvent removeMonitor:self.guideClickLocalMonitor];
        self.guideClickLocalMonitor = nil;
    }
    [self stopGuideWindowTrackingTimer];
    if (self.guidePanel) {
        self.guidePanel.ignoresMouseEvents = YES;
    }
}

- (void)clearGuidePlattersAndMonitors {
    [self stopGuideHoverMonitors];
    for (NSView *v in self.guidePlatterViews) {
        [v removeFromSuperview];
    }
    [self.guidePlatterViews removeAllObjects];
    [self.guidePlattersById removeAllObjects];
    for (KlausInkAnnotationEntry *entry in self.guideInkEntriesById.allValues) {
        [entry detachFromSuperview];
    }
    [self.guideInkEntriesById removeAllObjects];
    [self.guideWindowAttachmentsById removeAllObjects];
}

- (NSArray<NSDictionary *> *)currentTrackableWindows {
    if (self.testWindowSnapshotOverride) {
        return self.testWindowSnapshotOverride;
    }
    NSMutableArray<NSDictionary *> *out = [NSMutableArray array];
    pid_t myPid = getpid();
    CFArrayRef rawList = CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
        kCGNullWindowID
    );
    if (!rawList) return out;
    NSArray *list = CFBridgingRelease(rawList);
    for (id obj in list) {
        if (![obj isKindOfClass:NSDictionary.class]) continue;
        NSDictionary *info = obj;
        int layer = [info[(id)kCGWindowLayer] intValue];
        if (layer != 0) continue;
        pid_t ownerPid = [info[(id)kCGWindowOwnerPID] intValue];
        if (ownerPid == myPid) continue;
        double alpha = info[(id)kCGWindowAlpha] ? [info[(id)kCGWindowAlpha] doubleValue] : 1.0;
        if (alpha <= 0.01) continue;
        uint32_t wid = [info[(id)kCGWindowNumber] unsignedIntValue];
        if (wid == 0) continue;
        NSDictionary *bDict = [info[(id)kCGWindowBounds] isKindOfClass:NSDictionary.class] ? info[(id)kCGWindowBounds] : nil;
        if (!bDict) continue;
        CGRect rect = CGRectZero;
        if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bDict, &rect)) continue;
        if (rect.size.width <= 1.0 || rect.size.height <= 1.0) continue;
        [out addObject:@{
            @"windowId": @(wid),
            @"x": @(rect.origin.x),
            @"y": @(rect.origin.y),
            @"width": @(rect.size.width),
            @"height": @(rect.size.height),
        }];
    }
    return out;
}

static CGRect KlausWindowDictRect(NSDictionary *w) {
    return CGRectMake(
        [w[@"x"] doubleValue],
        [w[@"y"] doubleValue],
        [w[@"width"] doubleValue],
        [w[@"height"] doubleValue]
    );
}

- (void)bindWindowAttachmentIfNeededForKey:(NSString *)key
                                  anchorPt:(CGPoint)anchorPt
                            annotationRect:(CGRect)annotationRect
                                windowList:(NSArray<NSDictionary *> *)windowList {
    if (!key.length || self.guideWindowAttachmentsById[key]) return;
    NSInteger matchedIdx = NSNotFound;
    for (NSUInteger i = 0; i < windowList.count; i++) {
        CGRect wr = KlausWindowDictRect(windowList[i]);
        if (CGRectContainsPoint(wr, anchorPt)) {
            matchedIdx = (NSInteger)i;
            break;
        }
    }
    if (matchedIdx == NSNotFound) {
        for (NSUInteger i = 0; i < windowList.count; i++) {
            CGRect wr = KlausWindowDictRect(windowList[i]);
            if (CGRectIntersectsRect(wr, annotationRect)) {
                matchedIdx = (NSInteger)i;
                break;
            }
        }
    }
    if (matchedIdx == NSNotFound) return;
    NSDictionary *target = windowList[(NSUInteger)matchedIdx];
    uint32_t wid = [target[@"windowId"] unsignedIntValue];
    if (wid == 0) return;
    NSMutableSet<NSNumber *> *aboveIntersecting = [NSMutableSet set];
    for (NSInteger j = 0; j < matchedIdx; j++) {
        NSDictionary *above = windowList[(NSUInteger)j];
        CGRect ar = KlausWindowDictRect(above);
        if (CGRectIntersectsRect(ar, annotationRect)) {
            uint32_t awid = [above[@"windowId"] unsignedIntValue];
            if (awid > 0) [aboveIntersecting addObject:@(awid)];
        }
    }
    KlausAnnotationWindowAttachment *att = [[KlausAnnotationWindowAttachment alloc] init];
    att.windowId = wid;
    att.initialWindowBounds = KlausWindowDictRect(target);
    att.annotationBounds = annotationRect;
    att.initialIntersectingAboveWindowIds = aboveIntersecting;
    self.guideWindowAttachmentsById[key] = att;
}

- (void)cleanupGuidePanelIfEmpty {
    BOOL hasVisiblePlatter = NO;
    for (KlausGuidePlatterView *pv in self.guidePlattersById.allValues) {
        if (!pv.dismissing) { hasVisiblePlatter = YES; break; }
    }
    BOOL hasVisibleInk = NO;
    for (KlausInkAnnotationEntry *ie in self.guideInkEntriesById.allValues) {
        if (!ie.dismissing) { hasVisibleInk = YES; break; }
    }
    if (!hasVisiblePlatter && !hasVisibleInk && self.guidePlattersById.count == 0 && self.guideInkEntriesById.count == 0) {
        [self stopGuideHoverMonitors];
        [self.guideInkView.segmentsBuffer setLength:0];
        self.guideInkView.segmentCount = 0;
        [self.guideInkView releaseDrawableBacking];
        KlausHideOverlayPanel(self.guidePanel);
        self.guideActive = NO;
        [self updateDisplayLinkState];
    } else if (!hasVisiblePlatter && !hasVisibleInk) {
        [self stopGuideWindowTrackingTimer];
    }
}

- (void)zeroInkSegmentsInRange:(NSRange)range scaleFactor:(float)factor {
    if (!self.guideInkView || self.guideInkView.segmentCount == 0 || range.length == 0) return;
    NSUInteger total = self.guideInkView.segmentCount;
    if (range.location >= total) return;
    NSUInteger end = MIN(total, range.location + range.length);
    KlausInkSegmentGPU *segs = (KlausInkSegmentGPU *)self.guideInkView.segmentsBuffer.mutableBytes;
    if (!segs) return;
    for (NSUInteger i = range.location; i < end; i++) {
        segs[i].fade = fmaxf(0.0f, fminf(1.0f, factor));
        if (factor <= 0.001f) {
            segs[i].opacity = 0.0f;
        }
    }
    [self.guideInkView drawNow];
}

- (void)fadeOutGuideAnnotationWithKey:(NSString *)key
                             duration:(NSTimeInterval)duration
                               action:(NSString *)actionName
                             animated:(BOOL)animated {
    if (!key.length) return;
    KlausGuidePlatterView *platter = self.guidePlattersById[key];
    KlausInkAnnotationEntry *inkEntry = self.guideInkEntriesById[key];
    if (!platter && !inkEntry) return;
    if ((platter && platter.dismissing) || (inkEntry && inkEntry.dismissing)) return;

    [self.guideWindowAttachmentsById removeObjectForKey:key];
    if (actionName.length > 0) {
        EmitOverlayEvent(@{
            @"event": @"overlayAction",
            @"surface": @"guide",
            @"action": actionName,
            @"requestId": key,
        });
    }
    if (self.guidePanel) self.guidePanel.ignoresMouseEvents = YES;

    BOOL doAnim = animated && duration > 0.01 && !EffectiveReducedMotion(nil);
    if (platter) {
        platter.dismissing = YES;
        [platter cancelCloseHideTimer];
        if (doAnim) {
            __weak KlausOverlayManager *weakSelf = self;
            [NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
                ctx.duration = duration;
                ctx.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseInEaseOut];
                platter.animator.alphaValue = 0.0;
            } completionHandler:^{
                KlausOverlayManager *s = weakSelf;
                if (!s) return;
                if (s.guidePlattersById[key] == platter) {
                    [s.guidePlattersById removeObjectForKey:key];
                }
                [s.guidePlatterViews removeObject:platter];
                [platter removeFromSuperview];
                [s cleanupGuidePanelIfEmpty];
            }];
        } else {
            [self.guidePlattersById removeObjectForKey:key];
            [self.guidePlatterViews removeObject:platter];
            [platter removeFromSuperview];
        }
    }

    if (inkEntry) {
        inkEntry.dismissing = YES;
        [inkEntry detachFromSuperview];
        NSRange range = inkEntry.segmentRange;
        if (doAnim) {
            CFTimeInterval startedAt = CACurrentMediaTime();
            __weak KlausOverlayManager *weakSelf = self;
            NSTimer *fadeTimer = [NSTimer timerWithTimeInterval:0.016 repeats:YES block:^(NSTimer * _Nonnull t) {
                KlausOverlayManager *s = weakSelf;
                if (!s || !s.guideActive || s.guideInkEntriesById[key] != inkEntry) {
                    [t invalidate];
                    return;
                }
                double elapsed = CACurrentMediaTime() - startedAt;
                float progress = (float)fmin(1.0, fmax(0.0, elapsed / duration));
                float factor = 1.0f - progress;
                [s zeroInkSegmentsInRange:range scaleFactor:factor];
                if (progress >= 1.0f) {
                    [t invalidate];
                    [s.guideInkEntriesById removeObjectForKey:key];
                    [s cleanupGuidePanelIfEmpty];
                }
            }];
            [[NSRunLoop mainRunLoop] addTimer:fadeTimer forMode:NSRunLoopCommonModes];
        } else {
            [self zeroInkSegmentsInRange:range scaleFactor:0.0f];
            [self.guideInkEntriesById removeObjectForKey:key];
        }
    }

    if (!doAnim) {
        [self cleanupGuidePanelIfEmpty];
    }
}

- (NSArray<NSString *> *)pollGuideWindowTrackingAnimated:(BOOL)animated {
    if (!self.guideActive || self.guideWindowAttachmentsById.count == 0) {
        [self stopGuideWindowTrackingTimer];
        return @[];
    }
    NSArray<NSDictionary *> *windowList = [self currentTrackableWindows];
    NSMutableArray<NSString *> *invalidated = [NSMutableArray array];
    NSArray<NSString *> *keys = [self.guideWindowAttachmentsById.allKeys copy];
    for (NSString *key in keys) {
        KlausAnnotationWindowAttachment *att = self.guideWindowAttachmentsById[key];
        if (!att) continue;
        NSInteger foundIdx = NSNotFound;
        CGRect currentBounds = CGRectZero;
        for (NSUInteger i = 0; i < windowList.count; i++) {
            if ([windowList[i][@"windowId"] unsignedIntValue] == att.windowId) {
                foundIdx = (NSInteger)i;
                currentBounds = KlausWindowDictRect(windowList[i]);
                break;
            }
        }
        BOOL changed = NO;
        if (foundIdx == NSNotFound) {
            changed = YES;
        } else {
            CGRect init = att.initialWindowBounds;
            CGFloat dx = fabs(currentBounds.origin.x - init.origin.x);
            CGFloat dy = fabs(currentBounds.origin.y - init.origin.y);
            CGFloat dw = fabs(currentBounds.size.width - init.size.width);
            CGFloat dh = fabs(currentBounds.size.height - init.size.height);
            CGFloat maxDelta = fmax(fmax(dx, dy), fmax(dw, dh));
            if (maxDelta >= kKlausWindowMoveResizeThresholdPt) {
                changed = YES;
            } else {
                for (NSInteger j = 0; j < foundIdx; j++) {
                    NSDictionary *above = windowList[(NSUInteger)j];
                    uint32_t awid = [above[@"windowId"] unsignedIntValue];
                    if (awid == 0 || [att.initialIntersectingAboveWindowIds containsObject:@(awid)]) continue;
                    if (CGRectIntersectsRect(KlausWindowDictRect(above), att.annotationBounds)) {
                        changed = YES;
                        break;
                    }
                }
            }
        }
        if (changed) {
            [invalidated addObject:key];
            [self fadeOutGuideAnnotationWithKey:key
                                       duration:kKlausWindowChangeFadeDurationSec
                                         action:@"annotationWindowChanged"
                                       animated:animated];
        }
    }
    return invalidated;
}

- (void)ensureGuideWindowTrackingTimer {
    if (self.guideWindowAttachmentsById.count == 0 || !self.guideActive) {
        [self stopGuideWindowTrackingTimer];
        return;
    }
    if (self.guideWindowTrackTimer) return;
    __weak KlausOverlayManager *weakSelf = self;
    NSTimer *timer = [NSTimer timerWithTimeInterval:kKlausWindowTrackIntervalSec repeats:YES block:^(NSTimer * _Nonnull t) {
        (void)t;
        KlausOverlayManager *s = weakSelf;
        if (!s) return;
        [s pollGuideWindowTrackingAnimated:YES];
    }];
    [[NSRunLoop mainRunLoop] addTimer:timer forMode:NSRunLoopCommonModes];
    self.guideWindowTrackTimer = timer;
}

- (void)updateGuideHoverAtTopLeftPoint:(CGPoint)pt {
    if (!self.guideActive || !self.guidePanel || (self.guidePlattersById.count == 0 && self.guideInkEntriesById.count == 0)) {
        if (self.guidePanel && !self.guidePanel.ignoresMouseEvents) {
            self.guidePanel.ignoresMouseEvents = YES;
        }
        return;
    }
    BOOL insideAnyClose = NO;
    for (KlausGuidePlatterView *platter in self.guidePlattersById.allValues) {
        if (!platter || platter.hidden || platter.dismissing || !platter.isInkPlatter) continue;
        CGRect hoverUnion = CGRectUnion(platter.unionScreenTopLeft, platter.closeScreenTopLeft);
        CGRect hoverBox = CGRectInset(hoverUnion, -6.0, -6.0);
        BOOL insidePlatter = CGRectContainsPoint(hoverBox, pt);
        [platter setCloseButtonHovered:insidePlatter animated:YES];
        if ((insidePlatter || platter.closeHovered)
            && CGRectContainsPoint(CGRectInset(platter.closeScreenTopLeft, -3.0, -3.0), pt)) {
            insideAnyClose = YES;
        }
    }
    for (KlausInkAnnotationEntry *entry in self.guideInkEntriesById.allValues) {
        if (!entry || entry.dismissing) continue;
        CGRect hoverUnion = CGRectUnion(entry.boundsScreenTopLeft, entry.closeScreenTopLeft);
        CGRect hoverBox = CGRectInset(hoverUnion, -8.0, -8.0);
        BOOL insideInk = CGRectContainsPoint(hoverBox, pt);
        [entry setCloseButtonHovered:insideInk inHostView:self.guideInkView animated:YES];
        if ((insideInk || entry.closeHovered)
            && CGRectContainsPoint(CGRectInset(entry.closeScreenTopLeft, -3.0, -3.0), pt)) {
            insideAnyClose = YES;
        }
    }
    BOOL nextIgnore = !insideAnyClose;
    if (self.guidePanel.ignoresMouseEvents != nextIgnore) {
        self.guidePanel.ignoresMouseEvents = nextIgnore;
    }
}

- (NSArray<NSString *> *)handleGuidePlainLeftClickAtTopLeftPoint:(CGPoint)pt animated:(BOOL)animated {
    if (!self.guideActive || !self.guidePanel) return @[];
    if (self.islandActive && self.islandPanel && self.islandPanel.visible) {
        NSRect visCocoa = NSInsetRect(self.islandPanel.frame, kKlausIslandShadowPad, kKlausIslandShadowPad);
        if (CGRectContainsPoint(TopLeftRectFromScreenRect(visCocoa), pt)) return @[];
    }
    if (self.contextMenuPanel && self.contextMenuPanel.visible) {
        if (CGRectContainsPoint(TopLeftRectFromScreenRect(self.contextMenuPanel.frame), pt)) return @[];
    }
    if (self.dialogPanel && self.dialogPanel.visible) {
        if (CGRectContainsPoint(TopLeftRectFromScreenRect(self.dialogPanel.frame), pt)) return @[];
    }

    NSMutableArray<NSString *> *hitKeys = [NSMutableArray array];
    NSArray<KlausGuidePlatterView *> *platters = [self.guidePlattersById.allValues copy];
    for (KlausGuidePlatterView *platter in platters) {
        if (!platter || platter.hidden || platter.dismissing) continue;
        CGRect hitBox = CGRectInset(CGRectUnion(platter.unionScreenTopLeft, platter.closeScreenTopLeft), -4.0, -4.0);
        if (CGRectContainsPoint(hitBox, pt) && platter.platterKey.length > 0) {
            [hitKeys addObject:platter.platterKey];
        }
    }
    NSArray<KlausInkAnnotationEntry *> *inks = [self.guideInkEntriesById.allValues copy];
    for (KlausInkAnnotationEntry *entry in inks) {
        if (!entry || entry.dismissing) continue;
        CGRect hitBox = CGRectInset(CGRectUnion(entry.boundsScreenTopLeft, entry.closeScreenTopLeft), -6.0, -6.0);
        if (CGRectContainsPoint(hitBox, pt) && entry.itemId.length > 0) {
            [hitKeys addObject:entry.itemId];
        }
    }
    for (NSString *key in hitKeys) {
        [self fadeOutGuideAnnotationWithKey:key
                                   duration:kKlausDismissFadeDurationSec
                                     action:@"dismissPlatter"
                                   animated:animated];
    }
    return hitKeys;
}

- (void)ensureGuideHoverMonitors {
    if (!self.guideHoverGlobalMonitor && !self.guideHoverLocalMonitor) {
        __weak KlausOverlayManager *weakSelf = self;
        NSEventMask mask = NSEventMaskMouseMoved | NSEventMaskLeftMouseDragged;
        self.guideHoverGlobalMonitor = [NSEvent addGlobalMonitorForEventsMatchingMask:mask handler:^(NSEvent * _Nonnull ev) {
            (void)ev;
            KlausOverlayManager *s = weakSelf;
            if (!s) return;
            [s updateGuideHoverAtTopLeftPoint:TopLeftPointFromScreenPoint(NSEvent.mouseLocation)];
        }];
        self.guideHoverLocalMonitor = [NSEvent addLocalMonitorForEventsMatchingMask:mask handler:^NSEvent * _Nullable(NSEvent * _Nonnull ev) {
            KlausOverlayManager *s = weakSelf;
            if (s) {
                [s updateGuideHoverAtTopLeftPoint:TopLeftPointFromScreenPoint(NSEvent.mouseLocation)];
            }
            return ev;
        }];
    }
    if (!self.guideClickGlobalMonitor && !self.guideClickLocalMonitor) {
        __weak KlausOverlayManager *weakSelf = self;
        self.guideClickGlobalMonitor = [NSEvent addGlobalMonitorForEventsMatchingMask:NSEventMaskLeftMouseDown handler:^(NSEvent * _Nonnull ev) {
            (void)ev;
            KlausOverlayManager *s = weakSelf;
            if (!s) return;
            [s handleGuidePlainLeftClickAtTopLeftPoint:TopLeftPointFromScreenPoint(NSEvent.mouseLocation) animated:YES];
        }];
        self.guideClickLocalMonitor = [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskLeftMouseDown handler:^NSEvent * _Nullable(NSEvent * _Nonnull ev) {
            KlausOverlayManager *s = weakSelf;
            if (s && ev.window != s.guidePanel) {
                [s handleGuidePlainLeftClickAtTopLeftPoint:TopLeftPointFromScreenPoint(NSEvent.mouseLocation) animated:YES];
            }
            return ev;
        }];
    }
    [self ensureGuideWindowTrackingTimer];
}

- (void)dismissGuidePlatterWithKey:(NSString *)key {
    [self fadeOutGuideAnnotationWithKey:key
                               duration:kKlausDismissFadeDurationSec
                                 action:@"dismissPlatter"
                               animated:YES];
}

static BOOL KlausRectIntersectsPlaced(CGRect candidate, NSArray<NSValue *> *placedRects, CGFloat gap, CGRect * _Nullable outHit) {
    for (NSValue *val in placedRects) {
        CGRect r = CGRectInset(val.rectValue, -gap, -gap);
        if (CGRectIntersectsRect(candidate, r)) {
            if (outHit) *outHit = val.rectValue;
            return YES;
        }
    }
    return NO;
}

- (NSDictionary *)handleGuide:(NSDictionary *)args {
    if (args[@"testWindowSnapshot"] != nil) {
        self.testWindowSnapshotOverride = [args[@"testWindowSnapshot"] isKindOfClass:NSArray.class]
            ? args[@"testWindowSnapshot"]
            : nil;
    }
    if ([args[@"testPollWindowTracking"] boolValue]) {
        BOOL pollAnim = args[@"animate"] ? [args[@"animate"] boolValue] : NO;
        NSArray<NSString *> *invalidated = [self pollGuideWindowTrackingAnimated:pollAnim];
        return @{
            @"ok": @YES,
            @"invalidatedIds": invalidated,
            @"visible": self.guideActive ? @YES : @NO,
            @"platterCount": @(self.guidePlattersById.count),
            @"inkCount": @(self.guideInkEntriesById.count),
        };
    }
    if ([args[@"testPlainLeftClickAt"] isKindOfClass:NSDictionary.class]) {
        NSDictionary *ptDict = args[@"testPlainLeftClickAt"];
        CGPoint pt = CGPointMake([ptDict[@"x"] doubleValue], [ptDict[@"y"] doubleValue]);
        BOOL clickAnim = args[@"animate"] ? [args[@"animate"] boolValue] : NO;
        NSArray<NSString *> *dismissedIds = [self handleGuidePlainLeftClickAtTopLeftPoint:pt animated:clickAnim];
        return @{
            @"ok": @YES,
            @"dismissedIds": dismissedIds,
            @"visible": self.guideActive ? @YES : @NO,
            @"platterCount": @(self.guidePlattersById.count),
            @"inkCount": @(self.guideInkEntriesById.count),
        };
    }
    if ([args[@"testHoverAt"] isKindOfClass:NSDictionary.class]) {
        NSDictionary *ptDict = args[@"testHoverAt"];
        CGPoint pt = CGPointMake([ptDict[@"x"] doubleValue], [ptDict[@"y"] doubleValue]);
        BOOL hoverAnim = args[@"animate"] ? [args[@"animate"] boolValue] : NO;
        for (KlausGuidePlatterView *platter in self.guidePlattersById.allValues) {
            if (!platter || platter.hidden || platter.dismissing || !platter.isInkPlatter) continue;
            CGRect hoverBox = CGRectInset(CGRectUnion(platter.unionScreenTopLeft, platter.closeScreenTopLeft), -6.0, -6.0);
            [platter setCloseButtonHovered:CGRectContainsPoint(hoverBox, pt) animated:hoverAnim];
        }
        for (KlausInkAnnotationEntry *entry in self.guideInkEntriesById.allValues) {
            if (!entry || entry.dismissing) continue;
            CGRect hoverBox = CGRectInset(CGRectUnion(entry.boundsScreenTopLeft, entry.closeScreenTopLeft), -8.0, -8.0);
            [entry setCloseButtonHovered:CGRectContainsPoint(hoverBox, pt) inHostView:self.guideInkView animated:hoverAnim];
        }
        [self updateGuideHoverAtTopLeftPoint:pt];
        NSMutableArray<NSString *> *hoveredCloseIds = [NSMutableArray array];
        BOOL closeUsesGlass = NO;
        CGFloat closeW = 0.0, closeH = 0.0;
        for (KlausGuidePlatterView *pv in self.guidePlattersById.allValues) {
            if (pv.closeHovered && pv.closeButton && !pv.closeButton.hidden) {
                [hoveredCloseIds addObject:pv.platterKey ?: @""];
                closeUsesGlass = closeUsesGlass || pv.closeButton.usesGlassEffect;
                closeW = NSWidth(pv.closeButton.frame);
                closeH = NSHeight(pv.closeButton.frame);
            }
        }
        for (KlausInkAnnotationEntry *ie in self.guideInkEntriesById.allValues) {
            if (ie.closeHovered && ie.closeButton && !ie.closeButton.hidden) {
                [hoveredCloseIds addObject:ie.itemId ?: @""];
                closeUsesGlass = closeUsesGlass || ie.closeButton.usesGlassEffect;
                closeW = NSWidth(ie.closeButton.frame);
                closeH = NSHeight(ie.closeButton.frame);
            }
        }
        return @{
            @"ok": @YES,
            @"hoveredCloseIds": hoveredCloseIds,
            @"closeButtonWidth": @(closeW),
            @"closeButtonHeight": @(closeH),
            @"closeButtonUsesGlass": closeUsesGlass ? @YES : @NO,
            @"ignoresMouseEvents": self.guidePanel.ignoresMouseEvents ? @YES : @NO,
        };
    }
    if ([args[@"inspectLivePlatters"] boolValue]) {
        if (self.guidePanel && args[@"captureVisible"] != nil) {
            self.guidePanel.sharingType = [args[@"captureVisible"] boolValue] ? NSWindowSharingReadOnly : NSWindowSharingNone;
        }
        NSMutableArray<NSDictionary *> *liveFrames = [NSMutableArray array];
        for (KlausGuidePlatterView *pv in self.guidePlatterViews) {
            [liveFrames addObject:@{
                @"id": pv.platterKey ?: @"",
                @"isInkPlatter": pv.isInkPlatter ? @YES : @NO,
                @"usesGlassEffect": pv.usesGlassEffect ? @YES : @NO,
                @"effectInteractive": pv.effectInteractive ? @YES : @NO,
                @"cornerRadius": @(kKlausPlatterCornerRadius),
                @"hPad": @(pv.hPadValue),
                @"vPad": @(pv.vPadValue),
                @"fontSize": @(pv.fontSizeValue),
                @"textStyle": pv.textStyleName ?: @"",
                @"emphasized": pv.emphasized ? @YES : @NO,
                @"closeHovered": pv.closeHovered ? @YES : @NO,
                @"textBytes": @(pv.attributedLabel ? [pv.attributedLabel.string lengthOfBytesUsingEncoding:NSUTF8StringEncoding] : 0),
                @"cardX": @(pv.cardScreenTopLeft.origin.x),
                @"cardY": @(pv.cardScreenTopLeft.origin.y),
                @"cardWidth": @(pv.cardScreenTopLeft.size.width),
                @"cardHeight": @(pv.cardScreenTopLeft.size.height),
                @"ringX": @(pv.ringScreenTopLeft.x),
                @"ringY": @(pv.ringScreenTopLeft.y),
                @"unionX": @(pv.unionScreenTopLeft.origin.x),
                @"unionY": @(pv.unionScreenTopLeft.origin.y),
                @"unionWidth": @(pv.unionScreenTopLeft.size.width),
                @"unionHeight": @(pv.unionScreenTopLeft.size.height),
            }];
        }
        return @{
            @"ok": @YES,
            @"visible": self.guideActive ? @YES : @NO,
            @"platterCount": @(self.guidePlatterViews.count),
            @"inkCount": @(self.guideInkEntriesById.count),
            @"windowTrackingActive": self.guideWindowTrackTimer ? @YES : @NO,
            @"platterFrames": liveFrames,
            @"sharingNone": (!self.guidePanel || self.guidePanel.sharingType == NSWindowSharingNone) ? @YES : @NO,
        };
    }
    BOOL visible = args[@"visible"] ? [args[@"visible"] boolValue] : YES;
    if (!visible || [args[@"clear"] boolValue]) {
        [self clearGuidePlattersAndMonitors];
        [self.guideInkView.segmentsBuffer setLength:0];
        self.guideInkView.segmentCount = 0;
        [self.guideInkView releaseDrawableBacking];
        KlausHideOverlayPanel(self.guidePanel);
        self.guideActive = NO;
        [self updateDisplayLinkState];
        return @{@"ok": @YES, @"visible": @NO, @"segmentCount": @0, @"platterCount": @0};
    }

    BOOL hasExplicitTheme = [args[@"theme"] isKindOfClass:NSString.class]
        && ([args[@"theme"] isEqualToString:@"dark"] || [args[@"theme"] isEqualToString:@"light"]);
    NSString *theme = [args[@"theme"] isKindOfClass:NSString.class] ? args[@"theme"] : self.themePref;
    BOOL dark = IsDarkThemeForPreference(theme);
    BOOL reduced = EffectiveReducedMotion(args[@"reducedMotion"]);
    BOOL allowAnimate = args[@"animate"] ? ([args[@"animate"] boolValue] && !reduced) : !reduced;
    BOOL captureVisible = [args[@"captureVisible"] boolValue];

    NSArray *items = [args[@"items"] isKindOfClass:NSArray.class] ? args[@"items"] : @[];
    NSMutableData *rawSegData = [NSMutableData data];
    NSMutableArray<NSMutableDictionary *> *platterSpecs = [NSMutableArray array];
    NSMutableArray<NSDictionary *> *inkSpecs = [NSMutableArray array];
    NSUInteger segCount = 0;

    __block double minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9;
    void (^includePt)(double, double) = ^(double px, double py) {
        if (px < minX) minX = px;
        if (py < minY) minY = py;
        if (px > maxX) maxX = px;
        if (py > maxY) maxY = py;
    };

    NSUInteger itemSeq = 0;
    for (id raw in items) {
        if (![raw isKindOfClass:NSDictionary.class]) continue;
        NSDictionary *item = raw;
        NSString *itemId = ([item[@"id"] isKindOfClass:NSString.class] && [item[@"id"] length] > 0)
            ? item[@"id"]
            : [NSString stringWithFormat:@"__platter_%lu", (unsigned long)itemSeq];
        itemSeq++;
        NSString *kind = [item[@"kind"] isKindOfClass:NSString.class] ? item[@"kind"] : @"stroke";
        BOOL isRectKind = [kind isEqualToString:@"box"] || [kind isEqualToString:@"marker"];
        simd_float4 col = ParseHexColor(item[@"color"], simd_make_float4(0.14f, 0.56f, 0.98f, 1.0f));
        float width = isRectKind
            ? ([item[@"strokeWidth"] isKindOfClass:NSNumber.class] ? [item[@"strokeWidth"] floatValue] : 2.0f)
            : ([item[@"width"] isKindOfClass:NSNumber.class] ? [item[@"width"] floatValue] : 2.0f);
        float opacity = [item[@"opacity"] isKindOfClass:NSNumber.class] ? [item[@"opacity"] floatValue] : 0.95f;
        float fade = [item[@"fade"] isKindOfClass:NSNumber.class] ? [item[@"fade"] floatValue] : 1.0f;
        NSUInteger itemSegStart = segCount;
        double itemMinX = 1e9, itemMinY = 1e9, itemMaxX = -1e9, itemMaxY = -1e9;
        CGPoint itemAnchor = CGPointZero;
        BOOL hasItemAnchor = NO;

        if ([kind isEqualToString:@"erase"] || [kind isEqualToString:@"eraseRect"]) {
            // 0x100b29d58: masks do not enlarge the drawable or affect later layers.
            NSArray *pts = item[@"points"];
            for (NSUInteger i = pts.count == 1 ? 0 : 1; i < pts.count; i++) {
                NSDictionary *a = pts[i ? i - 1 : 0], *b = pts[i];
                KlausInkSegmentGPU seg = {0};
                seg.p0 = simd_make_float2([a[@"x"] floatValue], [a[@"y"] floatValue]);
                seg.p1 = simd_make_float2([b[@"x"] floatValue], [b[@"y"] floatValue]);
                seg.width = width;
                seg.kind = [kind isEqualToString:@"erase"] ? 4.0f : 5.0f;
                [rawSegData appendBytes:&seg length:sizeof(seg)];
                segCount++;
            }
        } else if ([kind isEqualToString:@"stroke"] || [kind isEqualToString:@"arrow"]) {
            NSArray *pts = [item[@"points"] isKindOfClass:NSArray.class] ? item[@"points"] : @[];
            for (NSUInteger i = 1; i < pts.count; i++) {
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
                includePt(seg.p0.x - 14.0, seg.p0.y - 14.0);
                includePt(seg.p0.x + 14.0, seg.p0.y + 14.0);
                includePt(seg.p1.x - 14.0, seg.p1.y - 14.0);
                includePt(seg.p1.x + 14.0, seg.p1.y + 14.0);
                itemMinX = fmin(itemMinX, fmin(seg.p0.x, seg.p1.x));
                itemMinY = fmin(itemMinY, fmin(seg.p0.y, seg.p1.y));
                itemMaxX = fmax(itemMaxX, fmax(seg.p0.x, seg.p1.x));
                itemMaxY = fmax(itemMaxY, fmax(seg.p0.y, seg.p1.y));
                if (!hasItemAnchor) {
                    itemAnchor = CGPointMake(seg.p0.x, seg.p0.y);
                    hasItemAnchor = YES;
                }
                segCount++;
            }
            if ([kind isEqualToString:@"arrow"] && pts.count >= 2) {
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
                includePt(wing1.p1.x - 14.0, wing1.p1.y - 14.0);
                includePt(wing1.p1.x + 14.0, wing1.p1.y + 14.0);
                includePt(wing2.p1.x - 14.0, wing2.p1.y - 14.0);
                includePt(wing2.p1.x + 14.0, wing2.p1.y + 14.0);
                itemMinX = fmin(itemMinX, fmin(wing1.p1.x, wing2.p1.x));
                itemMinY = fmin(itemMinY, fmin(wing1.p1.y, wing2.p1.y));
                itemMaxX = fmax(itemMaxX, fmax(wing1.p1.x, wing2.p1.x));
                itemMaxY = fmax(itemMaxY, fmax(wing1.p1.y, wing2.p1.y));
                segCount += 2;
            }
        } else if ([kind isEqualToString:@"ring"]) {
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
            includePt(rx - rad - 14.0, ry - rad - 14.0);
            includePt(rx + rad + 14.0, ry + rad + 14.0);
            itemMinX = rx - rad; itemMinY = ry - rad;
            itemMaxX = rx + rad; itemMaxY = ry + rad;
            itemAnchor = CGPointMake(rx, ry);
            hasItemAnchor = YES;
            segCount++;
        } else if (([kind isEqualToString:@"box"] || [kind isEqualToString:@"marker"])) {
            float x = [item[@"x"] floatValue];
            float y = [item[@"y"] floatValue];
            float bw = [item[@"width"] isKindOfClass:NSNumber.class] ? [item[@"width"] floatValue] : 160.0f;
            float bh = [item[@"height"] isKindOfClass:NSNumber.class] ? [item[@"height"] floatValue] : 80.0f;
            KlausInkSegmentGPU seg;
            seg.p0 = simd_make_float2(x, y);
            seg.p1 = simd_make_float2(x + bw, y + bh);
            seg.color = col;
            seg.width = width;
            seg.opacity = opacity;
            seg.kind = [kind isEqualToString:@"marker"] ? 3.0f : 2.0f;
            seg.fade = fade;
            [rawSegData appendBytes:&seg length:sizeof(seg)];
            includePt(x - 14.0, y - 14.0);
            includePt(x + bw + 14.0, y + bh + 14.0);
            itemMinX = x; itemMinY = y;
            itemMaxX = x + bw; itemMaxY = y + bh;
            itemAnchor = CGPointMake(x + bw * 0.5, y + bh * 0.5);
            hasItemAnchor = YES;
            segCount++;
        }

        if (segCount > itemSegStart && itemMaxX >= itemMinX && itemMaxY >= itemMinY) {
            CGFloat pad = fmax(4.0, width * 0.5 + 2.0);
            CGRect inkBox = CGRectMake(itemMinX - pad, itemMinY - pad, fmax(8.0, (itemMaxX - itemMinX) + pad * 2.0), fmax(8.0, (itemMaxY - itemMinY) + pad * 2.0));
            if (!hasItemAnchor) {
                itemAnchor = CGPointMake(CGRectGetMidX(inkBox), CGRectGetMidY(inkBox));
            }
            [inkSpecs addObject:@{
                @"id": itemId,
                @"segLocation": @(itemSegStart),
                @"segLength": @(segCount - itemSegStart),
                @"bounds": [NSValue valueWithRect:NSRectFromCGRect(inkBox)],
                @"anchorX": @(itemAnchor.x),
                @"anchorY": @(itemAnchor.y),
            }];
        }

        NSString *label = [item[@"label"] isKindOfClass:NSString.class] ? item[@"label"] : nil;
        if ([kind isEqualToString:@"ink_platter"] && label.length) {
            CGFloat anchorX = [item[@"x"] doubleValue];
            CGFloat anchorY = [item[@"y"] doubleValue];
            NSString *canonicalStyle = @"";
            NSFont *inkFont = KlausResolvePlatterFont(item, &canonicalStyle);
            BOOL emphasized = [item[@"emphasized"] boolValue];
            CGFloat fontSize = inkFont.pointSize;
            CGFloat maxTextW = 360.0;
            CGFloat lineSpace = round(fontSize * 0.14);
            NSAttributedString *measureAttr = KlausBuildPlatterAttributedString(label, inkFont, nil, lineSpace, nil);
            NSRect measured = [measureAttr boundingRectWithSize:NSMakeSize(maxTextW, 640.0)
                options:(NSStringDrawingUsesLineFragmentOrigin | NSStringDrawingUsesFontLeading)];
            CGFloat singleLineH = ceil(inkFont.ascender - inkFont.descender + inkFont.leading);
            CGFloat textW = ceil(fmin(maxTextW + 4.0, fmax(24.0, measured.size.width + 4.0)));
            CGFloat textH = ceil(fmin(640.0, fmax(singleLineH + 2.0, measured.size.height + 2.0)));
            BOOL multiline = textH > (singleLineH * 1.48);

            NSString *bgMode = [item[@"backgroundMode"] isKindOfClass:NSString.class] ? item[@"backgroundMode"] : @"system";
            BOOL bgOff = [bgMode isEqualToString:@"off"];
            CGFloat hPad = bgOff ? 4.0 : (multiline ? 16.0 : 12.0);
            CGFloat vPad = bgOff ? 2.0 : (multiline ? 8.0 : 6.0);
            CGFloat pw = textW + hPad * 2.0;
            CGFloat ph = textH + vPad * 2.0;

            CGRect screenRect = TopLeftScreenBoundsContainingPoint(anchorX, anchorY);
            const CGFloat ringGap = 9.5; // 4.5pt ring radius + 1.0pt outer stroke + 4.0pt visual air gap
            CGFloat ringX = anchorX;
            CGFloat ringY = anchorY;
            CGFloat cardX = ringX + ringGap;
            CGFloat cardY = ringY - 7.0;
            BOOL placedLeft = NO;
            CGFloat minScreenX = CGRectGetMinX(screenRect) + 12.0;
            CGFloat maxScreenX = CGRectGetMaxX(screenRect) - pw - 12.0;
            if (maxScreenX >= minScreenX) {
                if (cardX > maxScreenX && (ringX - ringGap - pw) >= minScreenX) {
                    cardX = ringX - ringGap - pw;
                    placedLeft = YES;
                } else if (cardX > maxScreenX) {
                    cardX = maxScreenX;
                    if (ringX > cardX - 7.5 && ringX < cardX + pw + 7.5) {
                        if (cardX - ringGap >= CGRectGetMinX(screenRect) + 8.0) {
                            ringX = cardX - ringGap;
                        } else {
                            placedLeft = YES;
                            ringX = fmin(CGRectGetMaxX(screenRect) - 8.0, cardX + pw + ringGap);
                        }
                    }
                } else if (cardX < minScreenX) {
                    cardX = minScreenX;
                    ringX = fmax(CGRectGetMinX(screenRect) + 6.0, cardX - ringGap);
                }
            }
            CGFloat minScreenY = CGRectGetMinY(screenRect) + 12.0;
            CGFloat maxScreenY = CGRectGetMaxY(screenRect) - ph - 12.0;
            if (maxScreenY >= minScreenY) {
                cardY = fmax(minScreenY, fmin(maxScreenY, cardY));
            }
            ringY = fmax(cardY + 5.0, fmin(cardY + ph - 5.0, ringY));

            NSMutableDictionary *spec = [@{
                @"id": itemId,
                @"isInkPlatter": @YES,
                @"label": label,
                @"ringX": @(ringX),
                @"ringY": @(ringY),
                @"placedLeft": @(placedLeft),
                @"x": @(cardX),
                @"y": @(cardY),
                @"w": @(pw),
                @"h": @(ph),
                @"textW": @(textW),
                @"textH": @(textH),
                @"hPad": @(hPad),
                @"vPad": @(vPad),
                @"fontSize": @(fontSize),
                @"resolvedFont": inkFont,
                @"textStyle": canonicalStyle ?: @"",
                @"emphasized": @(emphasized),
                @"lineSpace": @(lineSpace),
                @"backgroundMode": bgMode,
            } mutableCopy];
            if ([item[@"backgroundColor"] isKindOfClass:NSString.class]) {
                spec[@"backgroundColor"] = item[@"backgroundColor"];
            }
            if ([item[@"textColor"] isKindOfClass:NSString.class]) {
                spec[@"textColor"] = item[@"textColor"];
            }
            [platterSpecs addObject:spec];
        } else if (label.length) {
            CGFloat lx = [item[@"labelX"] isKindOfClass:NSNumber.class] ? [item[@"labelX"] doubleValue] : [item[@"x"] doubleValue];
            CGFloat ly = [item[@"labelY"] isKindOfClass:NSNumber.class] ? [item[@"labelY"] doubleValue] : [item[@"y"] doubleValue];
            CGFloat pw = MIN(260.0, MAX(120.0, label.length * 9.0 + 48.0));
            CGFloat ph = 32.0;
            NSString *symName = [item[@"symbol"] isKindOfClass:NSString.class] ? item[@"symbol"] : @"hand.tap.fill";
            [platterSpecs addObject:[@{
                @"id": itemId,
                @"isInkPlatter": @NO,
                @"label": label,
                @"symbol": symName,
                @"x": @(lx),
                @"y": @(ly),
                @"w": @(pw),
                @"h": @(ph),
            } mutableCopy]];
        }
    }

    // PlatterPlacement collision solver: avoid top island bar (12pt composer gap)
    // and previously placed platters (8pt inter-platter gap) within screen bounds.
    NSMutableArray<NSValue *> *placedRects = [NSMutableArray array];
    const CGFloat platterGap = 8.0;
    if (self.islandActive && self.islandPanel && self.islandPanel.visible) {
        NSRect visCocoa = NSInsetRect(self.islandPanel.frame, kKlausIslandShadowPad, kKlausIslandShadowPad);
        CGFloat extraIslandClearance = fmax(0.0, kKlausIslandPlatterMinGapPt - platterGap);
        CGRect islandTopLeft = CGRectInset(TopLeftRectFromScreenRect(visCocoa), -extraIslandClearance, -extraIslandClearance);
        [placedRects addObject:[NSValue valueWithRect:NSRectFromCGRect(islandTopLeft)]];
    }
    for (NSMutableDictionary *spec in platterSpecs) {
        BOOL isInk = [spec[@"isInkPlatter"] boolValue];
        CGFloat cardX = [spec[@"x"] doubleValue];
        CGFloat cardY = [spec[@"y"] doubleValue];
        CGFloat pw = [spec[@"w"] doubleValue];
        CGFloat ph = [spec[@"h"] doubleValue];
        CGFloat ringX = isInk ? [spec[@"ringX"] doubleValue] : cardX;
        CGFloat ringY = isInk ? [spec[@"ringY"] doubleValue] : cardY;
        CGRect screenRect = TopLeftScreenBoundsContainingPoint(ringX, ringY);
        CGFloat minSX = CGRectGetMinX(screenRect) + 12.0;
        CGFloat maxSX = CGRectGetMaxX(screenRect) - 12.0;
        CGFloat minSY = CGRectGetMinY(screenRect) + 12.0;
        CGFloat maxSY = CGRectGetMaxY(screenRect) - 12.0;

        CGRect (^makeUnion)(CGFloat, CGFloat) = ^CGRect(CGFloat dx, CGFloat dy) {
            CGRect cRect = CGRectMake(cardX + dx, cardY + dy, pw, ph);
            if (!isInk) return cRect;
            CGRect rRect = CGRectMake(ringX + dx - 6.0, ringY + dy - 6.0, 12.0, 12.0);
            return CGRectUnion(cRect, rRect);
        };

        CGRect baseUnion = makeUnion(0.0, 0.0);
        CGFloat resolvedDx = 0.0;
        CGFloat resolvedDy = 0.0;
        CGRect hit = CGRectZero;
        if (KlausRectIntersectsPlaced(baseUnion, placedRects, platterGap, &hit)) {
            BOOL placed = NO;
            // 1. Prefer shifting downward into available screen space
            CGRect downCand = baseUnion;
            for (int step = 0; step < 16; step++) {
                CGRect stepHit = CGRectZero;
                if (!KlausRectIntersectsPlaced(downCand, placedRects, platterGap, &stepHit)) {
                    if (CGRectGetMaxY(downCand) <= maxSY) {
                        resolvedDy = downCand.origin.y - baseUnion.origin.y;
                        placed = YES;
                    }
                    break;
                }
                downCand.origin.y = CGRectGetMaxY(stepHit) + platterGap;
                if (CGRectGetMaxY(downCand) > maxSY) break;
            }
            // 2. Otherwise shift upward if room exists above
            if (!placed) {
                CGRect upCand = baseUnion;
                for (int step = 0; step < 16; step++) {
                    CGRect stepHit = CGRectZero;
                    if (!KlausRectIntersectsPlaced(upCand, placedRects, platterGap, &stepHit)) {
                        if (CGRectGetMinY(upCand) >= minSY) {
                            resolvedDy = upCand.origin.y - baseUnion.origin.y;
                            placed = YES;
                        }
                        break;
                    }
                    upCand.origin.y = CGRectGetMinY(stepHit) - platterGap - upCand.size.height;
                    if (CGRectGetMinY(upCand) < minSY) break;
                }
            }
            // 3. Otherwise shift horizontally right or left
            if (!placed) {
                CGRect rightCand = baseUnion;
                rightCand.origin.x = CGRectGetMaxX(hit) + platterGap;
                if (CGRectGetMaxX(rightCand) <= maxSX && !KlausRectIntersectsPlaced(rightCand, placedRects, platterGap, NULL)) {
                    resolvedDx = rightCand.origin.x - baseUnion.origin.x;
                    placed = YES;
                } else {
                    CGRect leftCand = baseUnion;
                    leftCand.origin.x = CGRectGetMinX(hit) - platterGap - leftCand.size.width;
                    if (CGRectGetMinX(leftCand) >= minSX && !KlausRectIntersectsPlaced(leftCand, placedRects, platterGap, NULL)) {
                        resolvedDx = leftCand.origin.x - baseUnion.origin.x;
                        placed = YES;
                    }
                }
            }
        }

        cardX += resolvedDx;
        cardY += resolvedDy;
        ringX += resolvedDx;
        ringY += resolvedDy;
        CGRect finalUnion = isInk
            ? CGRectUnion(CGRectMake(cardX, cardY, pw, ph), CGRectMake(ringX - 6.0, ringY - 6.0, 12.0, 12.0))
            : CGRectMake(cardX, cardY, pw, ph);

        spec[@"x"] = @(cardX);
        spec[@"y"] = @(cardY);
        if (isInk) {
            spec[@"ringX"] = @(ringX);
            spec[@"ringY"] = @(ringY);
        }
        spec[@"unionRect"] = [NSValue valueWithRect:NSRectFromCGRect(finalUnion)];
        [placedRects addObject:[NSValue valueWithRect:NSRectFromCGRect(finalUnion)]];

        includePt(CGRectGetMinX(finalUnion) - 8.0, CGRectGetMinY(finalUnion) - 8.0);
        includePt(CGRectGetMaxX(finalUnion) + 8.0, CGRectGetMaxY(finalUnion) + 8.0);
    }

    // Tight union bounding box around active annotations/platters (+56px glow margin)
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
        self.guidePanel.ignoresMouseEvents = YES;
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
            if (s.kind != 1.0f) {
                s.p1 = simd_make_float2(s.p1.x - originX, s.p1.y - originY);
            }
            dst[i] = s;
        }
    }

    Class glassCls = NSClassFromString(@"NSGlassEffectView");
    NSArray<NSDictionary *> *attachWindowList = [self currentTrackableWindows];
    NSMutableSet<NSString *> *activeKeys = [NSMutableSet set];
    NSMutableArray<NSView *> *orderedPlatters = [NSMutableArray array];
    NSMutableArray<NSDictionary *> *platterFramesOut = [NSMutableArray array];
    NSUInteger activeInkPlatterCount = 0;
    BOOL anyUsesGlassEffect = (glassCls != Nil);

    for (NSUInteger idx = 0; idx < platterSpecs.count; idx++) {
        NSDictionary *ps = platterSpecs[idx];
        NSString *platterKey = ps[@"id"];
        [activeKeys addObject:platterKey];
        BOOL isInkPlatter = [ps[@"isInkPlatter"] boolValue];
        NSString *label = ps[@"label"];
        CGFloat cardScreenX = [ps[@"x"] doubleValue];
        CGFloat cardScreenY = [ps[@"y"] doubleValue];
        CGFloat pw = [ps[@"w"] doubleValue];
        CGFloat ph = [ps[@"h"] doubleValue];
        CGFloat ringScreenX = isInkPlatter ? [ps[@"ringX"] doubleValue] : cardScreenX;
        CGFloat ringScreenY = isInkPlatter ? [ps[@"ringY"] doubleValue] : cardScreenY;

        CGFloat cardLeft = cardScreenX - topLeftBounds.origin.x;
        CGFloat cardTop = cardScreenY - topLeftBounds.origin.y;
        CGFloat ringLeft = ringScreenX - topLeftBounds.origin.x;
        CGFloat ringTop = ringScreenY - topLeftBounds.origin.y;

        CGFloat minLocalX = isInkPlatter ? fmin(cardLeft, ringLeft - 7.0) : cardLeft;
        CGFloat minLocalY = isInkPlatter ? fmin(cardTop - 6.0, ringTop - 7.0) : cardTop;
        CGFloat maxLocalX = isInkPlatter ? fmax(cardLeft + pw + 8.0, ringLeft + 7.0) : (cardLeft + pw);
        CGFloat maxLocalY = isInkPlatter ? fmax(cardTop + ph, ringTop + 7.0) : (cardTop + ph);
        CGFloat shadowPad = 12.0;
        CGFloat wrapW = (maxLocalX - minLocalX) + shadowPad * 2.0;
        CGFloat wrapH = (maxLocalY - minLocalY) + shadowPad * 2.0;
        NSRect wrapRect = NSMakeRect(
            minLocalX - shadowPad,
            topLeftBounds.size.height - maxLocalY - shadowPad,
            wrapW,
            wrapH
        );
        CGFloat cardLocalX = shadowPad + (cardLeft - minLocalX);
        CGFloat cardLocalY = wrapH - shadowPad - (cardTop - minLocalY) - ph;
        CGFloat ringLocalX = shadowPad + (ringLeft - minLocalX);
        CGFloat ringLocalY = wrapH - shadowPad - (ringTop - minLocalY);

        KlausGuidePlatterView *platterWrap = self.guidePlattersById[platterKey];
        BOOL isNewPlatter = (platterWrap == nil || platterWrap.isInkPlatter != isInkPlatter);
        if (isNewPlatter) {
            if (platterWrap) [platterWrap removeFromSuperview];
            platterWrap = [[KlausGuidePlatterView alloc] initWithFrame:wrapRect];
            platterWrap.wantsLayer = YES;
            platterWrap.layer.masksToBounds = NO;
            platterWrap.platterKey = platterKey;
            platterWrap.isInkPlatter = isInkPlatter;
            [self.guideInkView addSubview:platterWrap];
            self.guidePlattersById[platterKey] = platterWrap;
        } else {
            platterWrap.hidden = NO;
            if (allowAnimate && (fabs(platterWrap.frame.origin.x - wrapRect.origin.x) > 1.0 || fabs(platterWrap.frame.origin.y - wrapRect.origin.y) > 1.0)) {
                [NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
                    ctx.duration = 0.22;
                    ctx.timingFunction = [CAMediaTimingFunction functionWithControlPoints:0.22f :1.0f :0.36f :1.0f];
                    [platterWrap.animator setFrame:wrapRect];
                } completionHandler:nil];
            } else {
                platterWrap.frame = wrapRect;
            }
        }
        platterWrap.darkTheme = dark;
        if (hasExplicitTheme) {
            platterWrap.appearance = [NSAppearance appearanceNamed:(dark ? NSAppearanceNameDarkAqua : NSAppearanceNameAqua)];
        } else {
            platterWrap.appearance = nil;
        }

        if (isInkPlatter) {
            activeInkPlatterCount++;
            NSString *bgMode = ps[@"backgroundMode"] ?: @"system";
            BOOL hasBg = ![bgMode isEqualToString:@"off"];
            CGFloat fontSize = [ps[@"fontSize"] doubleValue];
            CGFloat lineSpace = [ps[@"lineSpace"] doubleValue];
            CGFloat hPad = [ps[@"hPad"] doubleValue];
            CGFloat vPad = [ps[@"vPad"] doubleValue];
            CGFloat textW = [ps[@"textW"] doubleValue];
            CGFloat textH = [ps[@"textH"] doubleValue];
            NSFont *inkFont = [ps[@"resolvedFont"] isKindOfClass:NSFont.class]
                ? (NSFont *)ps[@"resolvedFont"]
                : [NSFont systemFontOfSize:fontSize weight:NSFontWeightMedium];
            platterWrap.dismissing = NO;
            platterWrap.alphaValue = 1.0;
            platterWrap.hPadValue = hPad;
            platterWrap.vPadValue = vPad;
            platterWrap.fontSizeValue = fontSize;
            platterWrap.textStyleName = [ps[@"textStyle"] isKindOfClass:NSString.class] ? ps[@"textStyle"] : @"";
            platterWrap.emphasized = [ps[@"emphasized"] boolValue];

            BOOL hasCustomText = [ps[@"textColor"] isKindOfClass:NSString.class];
            simd_float4 customTextRgba = ParseHexColor(ps[@"textColor"], simd_make_float4(-1, -1, -1, -1));
            NSColor *customTextColor = (hasCustomText && customTextRgba.x >= 0.0f)
                ? [NSColor colorWithSRGBRed:customTextRgba.x green:customTextRgba.y blue:customTextRgba.z alpha:fmax(0.30, customTextRgba.w)]
                : nil;

            NSColor *tintColor = nil;
            if ([bgMode isEqualToString:@"color"] && [ps[@"backgroundColor"] isKindOfClass:NSString.class]) {
                simd_float4 bgRgba = ParseHexColor(ps[@"backgroundColor"], simd_make_float4(0.18f, 0.36f, 0.88f, 1.0f));
                tintColor = [NSColor colorWithSRGBRed:bgRgba.x green:bgRgba.y blue:bgRgba.z alpha:0.44];
            }

            NSColor *effectiveTextColor = customTextColor;
            NSShadow *textShadow = nil;
            if (!hasBg) {
                if (!effectiveTextColor) {
                    effectiveTextColor = dark
                        ? [NSColor colorWithWhite:0.98 alpha:1.0]
                        : [NSColor colorWithWhite:0.10 alpha:1.0];
                }
                textShadow = [[NSShadow alloc] init];
                textShadow.shadowBlurRadius = 3.0;
                textShadow.shadowOffset = NSMakeSize(0.0, -0.5);
                textShadow.shadowColor = dark
                    ? [NSColor colorWithWhite:0.0 alpha:0.72]
                    : [NSColor colorWithWhite:1.0 alpha:0.85];
            } else if (!effectiveTextColor) {
                effectiveTextColor = [NSColor labelColor];
            }

            NSColor *ringStrokeColor = customTextColor
                ?: (tintColor ? [tintColor colorWithAlphaComponent:0.96] : [NSColor colorWithSRGBRed:0.0 green:0.478 blue:1.0 alpha:0.96]);

            NSRect cardLocalRect = NSMakeRect(cardLocalX, cardLocalY, pw, ph);
            platterWrap.cardLocalRect = cardLocalRect;
            platterWrap.textLocalRect = NSMakeRect(hPad, vPad, textW, textH);
            platterWrap.ringLocalCenter = NSMakePoint(ringLocalX, ringLocalY);
            platterWrap.backgroundMode = bgMode;
            platterWrap.customTintColor = tintColor;
            platterWrap.resolvedTextColor = effectiveTextColor;

            // 1. Native NSGlassEffectView (or NSVisualEffectView fallback)
            if (hasBg) {
                if (!platterWrap.glassView) {
                    if (glassCls) {
                        NSView *gv = [[glassCls alloc] initWithFrame:cardLocalRect];
                        KlausVibrantContentView *ch = [[KlausVibrantContentView alloc] initWithFrame:NSMakeRect(0, 0, cardLocalRect.size.width, cardLocalRect.size.height)];
                        ch.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
                        @try {
                            if ([gv respondsToSelector:@selector(setContentView:)]) {
                                [gv setValue:ch forKey:@"contentView"];
                            } else {
                                [gv addSubview:ch];
                            }
                        } @catch (NSException *ex) {
                            (void)ex;
                            [gv addSubview:ch];
                        }
                        platterWrap.glassView = gv;
                        platterWrap.glassContentHost = ch;
                        platterWrap.usesGlassEffect = YES;
                        anyUsesGlassEffect = YES;
                    } else {
                        NSVisualEffectView *vev = [[NSVisualEffectView alloc] initWithFrame:cardLocalRect];
                        vev.material = NSVisualEffectMaterialHUDWindow;
                        vev.blendingMode = NSVisualEffectBlendingModeBehindWindow;
                        vev.state = NSVisualEffectStateActive;
                        vev.wantsLayer = YES;
                        vev.layer.cornerRadius = kKlausPlatterCornerRadius;
                        vev.layer.masksToBounds = YES;
                        platterWrap.glassView = vev;
                        platterWrap.usesGlassEffect = NO;
                        platterWrap.effectInteractive = NO;
                    }
                    [platterWrap addSubview:platterWrap.glassView];
                }
                platterWrap.glassView.frame = cardLocalRect;
                if (platterWrap.glassContentHost) {
                    platterWrap.glassContentHost.frame = NSMakeRect(0, 0, cardLocalRect.size.width, cardLocalRect.size.height);
                }
                platterWrap.glassView.hidden = NO;
                if (platterWrap.usesGlassEffect) {
                    BOOL appliedInteractive = NO;
                    @try {
                        if ([platterWrap.glassView respondsToSelector:@selector(setStyle:)]) {
                            [platterWrap.glassView setValue:@(0) forKey:@"style"];
                        }
                        if ([platterWrap.glassView respondsToSelector:@selector(setCornerRadius:)]) {
                            [platterWrap.glassView setValue:@(kKlausPlatterCornerRadius) forKey:@"cornerRadius"];
                        }
                        if ([platterWrap.glassView respondsToSelector:NSSelectorFromString(@"set_interactionState:")]) {
                            [platterWrap.glassView setValue:@(1) forKey:@"_interactionState"];
                            appliedInteractive = YES;
                        } else if ([platterWrap.glassView respondsToSelector:@selector(setEffectIsInteractive:)]) {
                            [platterWrap.glassView setValue:@YES forKey:@"effectIsInteractive"];
                            appliedInteractive = YES;
                        }
                        if ([platterWrap.glassView respondsToSelector:@selector(setTintColor:)]) {
                            [platterWrap.glassView setValue:tintColor forKey:@"tintColor"];
                        }
                    } @catch (NSException *ex) { (void)ex; }
                    platterWrap.effectInteractive = appliedInteractive;
                } else if ([platterWrap.glassView isKindOfClass:NSVisualEffectView.class]) {
                    NSVisualEffectView *vev = (NSVisualEffectView *)platterWrap.glassView;
                    vev.layer.cornerRadius = kKlausPlatterCornerRadius;
                    vev.maskImage = KlausRoundedMaskImage(cardLocalRect.size, kKlausPlatterCornerRadius);
                    vev.layer.backgroundColor = tintColor ? tintColor.CGColor : [NSColor clearColor].CGColor;
                }
            } else if (platterWrap.glassView) {
                platterWrap.glassView.hidden = YES;
            }

            // 2. Lightweight attributed text view supporting word wrap + inline [[sf:...]] attachments without NSTextFieldCell overhead
            if (!platterWrap.textView) {
                KlausAttributedTextView *tv = [[KlausAttributedTextView alloc] initWithFrame:NSMakeRect(hPad, vPad, textW, textH)];
                platterWrap.textView = tv;
            }
            NSView *textHost = platterWrap;
            BOOL vibrantText = NO;
            if (hasBg && platterWrap.glassView) {
                textHost = platterWrap.glassContentHost ?: platterWrap.glassView;
                vibrantText = !hasCustomText && [bgMode isEqualToString:@"system"];
            }
            if (platterWrap.textView.vibrantContent != vibrantText) {
                platterWrap.textView.vibrantContent = vibrantText;
            }
            if (platterWrap.textView.superview != textHost) {
                [platterWrap.textView removeFromSuperview];
                [textHost addSubview:platterWrap.textView];
            }
            platterWrap.textView.frame = (textHost == platterWrap)
                ? NSMakeRect(cardLocalX + hPad, cardLocalY + vPad, textW, textH)
                : NSMakeRect(hPad, vPad, textW, textH);
            NSAttributedString *attrText = KlausBuildPlatterAttributedString(label, inkFont, effectiveTextColor, lineSpace, textShadow);
            platterWrap.attributedLabel = attrText;
            platterWrap.textView.attributedText = attrText;

            // 3. Hollow 2.0pt stroked anchor ring outside top-left of the platter
            if (!platterWrap.ringLayer) {
                CAShapeLayer *ring = [CAShapeLayer layer];
                ring.fillColor = [NSColor clearColor].CGColor;
                ring.lineWidth = 2.0;
                [platterWrap.layer addSublayer:ring];
                platterWrap.ringLayer = ring;
            }
            [CATransaction begin];
            [CATransaction setDisableActions:YES];
            CGPathRef ringPath = CGPathCreateWithEllipseInRect(CGRectMake(ringLocalX - 4.5, ringLocalY - 4.5, 9.0, 9.0), NULL);
            platterWrap.ringLayer.path = ringPath;
            CGPathRelease(ringPath);
            platterWrap.ringLayer.fillColor = [NSColor clearColor].CGColor;
            platterWrap.ringLayer.strokeColor = ringStrokeColor.CGColor;
            platterWrap.ringLayer.lineWidth = 2.0;
            platterWrap.ringLayer.hidden = NO;
            [CATransaction commit];

            // 4. Hover-revealed 20x20 glass close button on top-right 45-degree corner arc (1.0s pointer-exit delay)
            const CGFloat closeD = kKlausCloseButtonDiameter;
            const CGFloat arcInset = kKlausPlatterCornerRadius * 0.2928932;
            CGFloat closeCenterX = NSMaxX(cardLocalRect) - arcInset;
            CGFloat closeCenterY = NSMaxY(cardLocalRect) - arcInset;
            NSRect closeRect = NSMakeRect(round(closeCenterX - closeD * 0.5), round(closeCenterY - closeD * 0.5), closeD, closeD);
            platterWrap.closeLocalRect = closeRect;
            __weak KlausOverlayManager *weakSelf = self;
            NSString *capturedKey = [platterKey copy];
            platterWrap.onClosePressed = ^{
                [weakSelf dismissGuidePlatterWithKey:capturedKey];
            };
            if (platterWrap.closeButton) {
                platterWrap.closeButton.frame = closeRect;
                platterWrap.closeButton.onPress = platterWrap.onClosePressed;
                [platterWrap.closeButton applyDarkTheme:dark];
            }

            // Record top-left screen geometry for hover/click hit-testing and window tracking
            CGRect cardTopLeft = CGRectMake(cardScreenX, cardScreenY, pw, ph);
            CGRect unionTopLeft = [ps[@"unionRect"] isKindOfClass:NSValue.class]
                ? NSRectToCGRect([ps[@"unionRect"] rectValue])
                : CGRectUnion(cardTopLeft, CGRectMake(ringScreenX - 6.0, ringScreenY - 6.0, 12.0, 12.0));
            CGFloat closeTopLeftX = (cardScreenX + pw - arcInset) - closeD * 0.5;
            CGFloat closeTopLeftY = (cardScreenY + arcInset) - closeD * 0.5;
            platterWrap.cardScreenTopLeft = cardTopLeft;
            platterWrap.unionScreenTopLeft = unionTopLeft;
            platterWrap.closeScreenTopLeft = CGRectMake(closeTopLeftX, closeTopLeftY, closeD, closeD);
            platterWrap.ringScreenTopLeft = CGPointMake(ringScreenX, ringScreenY);
            [self bindWindowAttachmentIfNeededForKey:platterKey
                                            anchorPt:CGPointMake(ringScreenX, ringScreenY)
                                      annotationRect:unionTopLeft
                                          windowList:attachWindowList];

            if (isNewPlatter && allowAnimate) {
                CASpringAnimation *spring = [CASpringAnimation animationWithKeyPath:@"transform.scale"];
                spring.fromValue = @0.84;
                spring.toValue = @1.0;
                spring.mass = 1.0;
                spring.stiffness = 245.0;
                spring.damping = 22.0; // damping ratio ~ 0.70
                spring.duration = kKlausPlatterSpringDurationSec;
                spring.removedOnCompletion = YES;
                [platterWrap.layer addAnimation:spring forKey:@"platterSpringExpand"];

                CABasicAnimation *fade = [CABasicAnimation animationWithKeyPath:@"opacity"];
                fade.fromValue = @0.0;
                fade.toValue = @1.0;
                fade.duration = kKlausPlatterSpringDurationSec;
                fade.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseOut];
                [platterWrap.layer addAnimation:fade forKey:@"platterAppear"];
            }

            [platterFramesOut addObject:@{
                @"id": platterKey,
                @"cardX": @(cardScreenX),
                @"cardY": @(cardScreenY),
                @"cardWidth": @(pw),
                @"cardHeight": @(ph),
                @"ringX": @(ringScreenX),
                @"ringY": @(ringScreenY),
                @"ringRadius": @4.5,
                @"cornerRadius": @(kKlausPlatterCornerRadius),
                @"hPad": @(hPad),
                @"vPad": @(vPad),
                @"closeDiameter": @(closeD),
                @"unionX": @(unionTopLeft.origin.x),
                @"unionY": @(unionTopLeft.origin.y),
                @"unionWidth": @(unionTopLeft.size.width),
                @"unionHeight": @(unionTopLeft.size.height),
                @"fontSize": @(fontSize),
                @"textStyle": platterWrap.textStyleName ?: @"",
                @"emphasized": platterWrap.emphasized ? @YES : @NO,
                @"usesGlassEffect": platterWrap.usesGlassEffect ? @YES : @NO,
                @"effectInteractive": platterWrap.effectInteractive ? @YES : @NO,
            }];
        } else {
            NSString *symName = ps[@"symbol"] ?: @"hand.tap.fill";
            NSColor *iconTint = dark
                ? [NSColor colorWithRed:0.42 green:0.78 blue:1.0 alpha:1.0]
                : [NSColor colorWithRed:0.10 green:0.46 blue:0.92 alpha:1.0];
            if (!platterWrap.cardLayer) {
                CALayer *cardLayer = [CALayer layer];
                cardLayer.cornerRadius = 14.0;
                cardLayer.masksToBounds = NO;
                cardLayer.borderWidth = 1.0;
                [platterWrap.layer addSublayer:cardLayer];
                KlausSymbolBadgeView *badge = [[KlausSymbolBadgeView alloc] initWithFrame:NSMakeRect(cardLocalX + 10, cardLocalY + 7, 18, 18)];
                [platterWrap addSubview:badge];
                CATextLayer *tf = KlausMakeStatusTextLayer(CGRectMake(32, 6, pw - 40.0, 20));
                tf.font = (__bridge CFTypeRef)KlausTitleFont();
                tf.fontSize = 13.0;
                [cardLayer addSublayer:tf];
                platterWrap.cardLayer = cardLayer;
                platterWrap.badgeView = badge;
                platterWrap.titleLayer = tf;
            }
            [CATransaction begin];
            [CATransaction setDisableActions:YES];
            platterWrap.cardLayer.frame = CGRectMake(cardLocalX, cardLocalY, pw, ph);
            platterWrap.badgeView.hidden = NO;
            platterWrap.badgeView.frame = NSMakeRect(cardLocalX + 10, cardLocalY + 7, 18, 18);
            platterWrap.cardLayer.borderWidth = 1.0;
            platterWrap.cardLayer.backgroundColor = (dark
                ? [NSColor colorWithRed:0.10 green:0.12 blue:0.17 alpha:0.84]
                : [NSColor colorWithRed:0.98 green:0.99 blue:1.0 alpha:0.88]).CGColor;
            platterWrap.cardLayer.borderColor = (dark
                ? [NSColor colorWithWhite:1.0 alpha:0.24]
                : [NSColor colorWithRed:0.15 green:0.24 blue:0.38 alpha:0.20]).CGColor;
            platterWrap.cardLayer.shadowColor = [NSColor blackColor].CGColor;
            platterWrap.cardLayer.shadowOpacity = dark ? 0.45f : 0.18f;
            platterWrap.cardLayer.shadowRadius = 7.0;
            platterWrap.cardLayer.shadowOffset = CGSizeMake(0.0, -3.0);
            CGPathRef sp = CGPathCreateWithRoundedRect(CGRectMake(0, 0, pw, ph), 14.0, 14.0, NULL);
            platterWrap.cardLayer.shadowPath = sp;
            CGPathRelease(sp);
            platterWrap.titleLayer.font = (__bridge CFTypeRef)KlausTitleFont();
            platterWrap.titleLayer.fontSize = 13.0;
            platterWrap.titleLayer.wrapped = NO;
            platterWrap.titleLayer.shadowOpacity = 0.0f;
            platterWrap.titleLayer.string = label;
            platterWrap.titleLayer.foregroundColor = (dark ? [NSColor colorWithWhite:0.96 alpha:1.0] : [NSColor colorWithWhite:0.12 alpha:1.0]).CGColor;
            platterWrap.titleLayer.frame = CGRectMake(32, 6, pw - 40.0, 20);
            platterWrap.badgeView.symbolName = symName;
            platterWrap.badgeView.tintColor = iconTint;
            [CATransaction commit];
        }

        [orderedPlatters addObject:platterWrap];
    }

    // Remove stale platters that are no longer present in the current active set.
    NSArray<NSString *> *existingKeys = [self.guidePlattersById.allKeys copy];
    for (NSString *k in existingKeys) {
        if (![activeKeys containsObject:k]) {
            KlausGuidePlatterView *stale = self.guidePlattersById[k];
            [self.guidePlattersById removeObjectForKey:k];
            [self.guideWindowAttachmentsById removeObjectForKey:k];
            [stale removeFromSuperview];
        }
    }
    [self.guidePlatterViews setArray:orderedPlatters];

    // Reconcile pure-graphic ink cluster entries for hover close button, plain left-click dismiss, and window tracking.
    NSMutableSet<NSString *> *activeInkIds = [NSMutableSet set];
    const CGFloat inkCloseD = kKlausCloseButtonDiameter;
    for (NSDictionary *inkSpec in inkSpecs) {
        NSString *inkId = inkSpec[@"id"];
        if (!inkId.length || [activeKeys containsObject:inkId]) continue;
        [activeInkIds addObject:inkId];
        CGRect inkBounds = NSRectToCGRect([inkSpec[@"bounds"] rectValue]);
        CGPoint anchorPt = CGPointMake([inkSpec[@"anchorX"] doubleValue], [inkSpec[@"anchorY"] doubleValue]);
        KlausInkAnnotationEntry *entry = self.guideInkEntriesById[inkId];
        if (!entry) {
            entry = [[KlausInkAnnotationEntry alloc] init];
            entry.itemId = inkId;
            self.guideInkEntriesById[inkId] = entry;
        }
        entry.dismissing = NO;
        entry.darkTheme = dark;
        entry.segmentRange = NSMakeRange([inkSpec[@"segLocation"] unsignedIntegerValue], [inkSpec[@"segLength"] unsignedIntegerValue]);
        entry.boundsScreenTopLeft = inkBounds;
        entry.anchorScreenTopLeft = anchorPt;
        CGFloat closeScreenX = CGRectGetMaxX(inkBounds) - inkCloseD * 0.5;
        CGFloat closeScreenY = CGRectGetMinY(inkBounds) - inkCloseD * 0.5;
        entry.closeScreenTopLeft = CGRectMake(closeScreenX, closeScreenY, inkCloseD, inkCloseD);
        CGFloat closeLocalX = round(closeScreenX - topLeftBounds.origin.x);
        CGFloat closeLocalY = round(topLeftBounds.size.height - (closeScreenY - topLeftBounds.origin.y) - inkCloseD);
        entry.closeLocalRect = NSMakeRect(closeLocalX, closeLocalY, inkCloseD, inkCloseD);
        __weak KlausOverlayManager *weakSelf = self;
        NSString *capturedInkId = [inkId copy];
        entry.onClosePressed = ^{
            [weakSelf dismissGuidePlatterWithKey:capturedInkId];
        };
        if (entry.closeButton) {
            entry.closeButton.frame = entry.closeLocalRect;
            entry.closeButton.onPress = entry.onClosePressed;
            [entry.closeButton applyDarkTheme:dark];
        }
        [self bindWindowAttachmentIfNeededForKey:inkId
                                        anchorPt:anchorPt
                                  annotationRect:inkBounds
                                      windowList:attachWindowList];
    }
    NSArray<NSString *> *existingInkIds = [self.guideInkEntriesById.allKeys copy];
    for (NSString *inkId in existingInkIds) {
        if (![activeInkIds containsObject:inkId]) {
            KlausInkAnnotationEntry *staleInk = self.guideInkEntriesById[inkId];
            [staleInk detachFromSuperview];
            [self.guideInkEntriesById removeObjectForKey:inkId];
            if (![activeKeys containsObject:inkId]) {
                [self.guideWindowAttachmentsById removeObjectForKey:inkId];
            }
        }
    }

    self.guideInkView.segmentsBuffer = segData;
    self.guideInkView.segmentCount = segCount;
    self.guideInkView.darkTheme = dark;
    self.guideInkView.reducedMotion = reduced;

    KlausShowOverlayPanel(self.guidePanel, YES);
    self.guideActive = YES;
    if (activeInkPlatterCount > 0 || self.guideInkEntriesById.count > 0) {
        [self ensureGuideHoverMonitors];
    } else {
        [self stopGuideHoverMonitors];
    }
    NSUInteger previousFrame = self.guideInkView.framesRendered;
    [self.guideInkView drawNow];
    if (!self.guideInkView.encoded || self.guideInkView.framesRendered == previousFrame) {
        return @{@"ok": @NO, @"error": @"guide_render_failed"};
    }
    [self updateDisplayLinkState];

    return @{
        @"ok": @YES,
        @"visible": @YES,
        @"windowNumber": @(self.guidePanel.windowNumber),
        @"segmentCount": @(segCount),
        @"platterCount": @(orderedPlatters.count),
        @"usesGlassEffect": anyUsesGlassEffect ? @YES : @NO,
        @"platterFrames": platterFramesOut,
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
    const CGFloat w = 312.0, h = 106.0, radius = 20.0;
    const CGFloat winW = w + pad * 2.0, winH = h + pad * 2.0;

    if (!self.confirmContainer) {
        NSView *box = [[NSView alloc] initWithFrame:NSMakeRect(pad, pad, w, h)];
        box.wantsLayer = YES;
        box.layer.backgroundColor = [NSColor clearColor].CGColor;

        CALayer *ringLayer = [CALayer layer];
        ringLayer.frame = CGRectMake(16, 16, 24, 24);
        ringLayer.contentsScale = 2.0;
        [box.layer addSublayer:ringLayer];

        CATextLayer *t = KlausMakeStatusTextLayer(CGRectMake(16, 48, w - 32, 48));
        t.wrapped = YES;
        t.font = (__bridge CFTypeRef)KlausTitleFont();
        t.fontSize = 13.0;
        t.string = @"Click";
        [box.layer addSublayer:t];

        CATextLayer *tm = KlausMakeStatusTextLayer(CGRectMake(48, 17, 58, 18));
        tm.string = @"3.0s · Tab";
        [box.layer addSublayer:tm];

        KlausPillButton *allow = [[KlausPillButton alloc] initWithTitle:@"Tab" target:self action:@selector(onConfirmAllowClicked:)];
        allow.tag = 601;
        allow.primary = YES;
        allow.frame = NSMakeRect(204, 13, 92, 30);
        [box addSubview:allow];

        KlausPillButton *deny = [[KlausPillButton alloc] initWithTitle:@"Esc" target:self action:@selector(onConfirmDenyClicked:)];
        deny.tag = 602;
        deny.frame = NSMakeRect(104, 13, 92, 30);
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
    BOOL zh = [args[@"language"] isEqual:@"zh"];
    BOOL voice = [args[@"voice"] boolValue] && !autoCountdown;
    [cAllow setTitle:voice ? (zh ? @"说“确认”" : @"Say “confirm”") : (zh ? @"允许一次  Tab" : @"Allow  Tab")];
    [cDeny setTitle:voice ? (zh ? @"说“取消”" : @"Say “cancel”") : (zh ? @"取消  Esc" : @"Cancel  Esc")];
    self.confirmAutoCountdown = autoCountdown;
    self.confirmDeadline = CFAbsoluteTimeGetCurrent() + self.confirmDurationSec;
    double initialProgress = [args[@"progress"] isKindOfClass:NSNumber.class] ? [args[@"progress"] doubleValue] : 1.0;
    KlausUpdateConfirmRingLayer(self.confirmRingLayer, (CGFloat)fmin(1.0, fmax(0.05, autoCountdown ? 1.0 : initialProgress)), dark);
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    self.confirmTitleLayer.string = label;
    self.confirmTitleLayer.foregroundColor = (dark ? [NSColor colorWithWhite:0.96 alpha:1.0] : [NSColor colorWithWhite:0.12 alpha:1.0]).CGColor;
    self.confirmTimerLayer.string = [NSString stringWithFormat:@"%.1fs", self.confirmDurationSec];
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
        @"visible": self.dialogPanel.isVisible && !self.confirmContainer.hidden ? @YES : @NO,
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

    [self finishFlight];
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
        [self clearGuidePlattersAndMonitors];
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

    [self.islandPublicGlassView removeFromSuperview];
    self.islandPublicGlassView = nil;
    // Permission onboarding owns the screen until dismissed. Drop hidden labels
    // and retire their backing stores while retaining the reusable panels.
    [self clearGuidePlattersAndMonitors];
    [self.islandPanel orderOut:nil];
    [self.pointerPanel orderOut:nil];
    [self.guidePanel orderOut:nil];
    [CATransaction flush];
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
    else if ([surface isEqualToString:@"contextMenu"] && self.contextMenuPanel.isVisible) { targetView = self.contextMenuView ?: self.contextMenuPanel.contentView; }
    else if ([surface isEqualToString:@"answerBubble"] && self.answerPanel.isVisible) { targetView = self.answerPanel.contentView; }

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
            if (cgCtx && sub.layer && sub == self.islandComposerBox) {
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
        if ([surface isEqualToString:@"guide"]) {
            scale = [args[@"scale"] isKindOfClass:NSNumber.class] ? fmax(1.0, fmin(3.0, [args[@"scale"] doubleValue])) : 1.0;
        }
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
                if (cgCtx && [sub isKindOfClass:KlausGuidePlatterView.class]) {
                    CGContextSaveGState(cgCtx);
                    CGContextTranslateCTM(cgCtx, sf.origin.x, sf.origin.y);
                    [(KlausGuidePlatterView *)sub renderOffscreenSnapshotInContext:cgCtx];
                    CGContextRestoreGState(cgCtx);
                } else {
                    NSBitmapImageRep *subRep = [sub bitmapImageRepForCachingDisplayInRect:sub.bounds];
                    if (subRep) {
                        [sub cacheDisplayInRect:sub.bounds toBitmapImageRep:subRep];
                        [subRep drawInRect:sf fromRect:NSZeroRect operation:NSCompositingOperationSourceOver fraction:1.0 respectFlipped:NO hints:nil];
                    }
                }
            }
            if ([surface isEqualToString:@"guide"]) {
                CGContextRef cgCtx = NSGraphicsContext.currentContext.CGContext;
                if (cgCtx) {
                    for (KlausInkAnnotationEntry *ie in self.guideInkEntriesById.allValues) {
                        if (ie.closeHovered && ie.closeButton && !ie.closeButton.hidden) {
                            CGContextSaveGState(cgCtx);
                            CGContextTranslateCTM(cgCtx, ie.closeButton.frame.origin.x, ie.closeButton.frame.origin.y);
                            [ie.closeButton renderOffscreenSnapshotInContext:cgCtx];
                            CGContextRestoreGState(cgCtx);
                        }
                    }
                }
            }
        } else {
            CGContextRef cgCtx = NSGraphicsContext.currentContext.CGContext;
            if (cgCtx && targetView.layer) {
                CGContextSaveGState(cgCtx);
                if (targetView.isFlipped) {
                    CGContextTranslateCTM(cgCtx, 0, b.size.height);
                    CGContextScaleCTM(cgCtx, 1.0, -1.0);
                }
                [targetView.layer renderInContext:cgCtx];
                CGContextRestoreGState(cgCtx);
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
        && (!self.answerPanel || self.answerPanel.sharingType == NSWindowSharingNone)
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
    if (self.islandActive) {
        st[@"islandPhase"] = self.islandPhase ?: @"idle";
        st[@"stopVisible"] = self.islandStopBtn.hidden ? @NO : @YES;
        st[@"inputFocused"] = @(self.islandTextField.inputFocused);
    }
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
        [self closeIslandContextMenu];
        [self finishFlight];
        [self showAnswer:@"" onScreen:PrimaryGlobalScreen()];
        [self.islandRootView.layer removeAnimationForKey:@"spaceFade"];
        // Keep persistent NSPanel and WindowServer surfaces alive across task cycles to prevent
        // AppKit/WindowServer per-cycle RSS accumulation; hide via alpha=0 + ignoresMouseEvents.
        [self resignIslandTextFieldRestoreFocus:YES];
        self.receiptDismissGen += 1;
        KlausSetBackdropActive(self.islandBackdropLayer, NO, 0.0);
        // Reuse the material view without keeping a live backdrop between calls.
        self.islandPublicGlassView.hidden = YES;
        self.islandPublicGlassView.frame = NSZeroRect;
        self.islandContainer.hidden = YES;
        [self.receiptOverlayView removeFromSuperview];
        self.receiptOverlayView = nil;
        self.receiptBody = nil;
        self.receiptTitle = nil;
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
        [self clearGuidePlattersAndMonitors];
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
        [loadedMetal releaseIdlePipelines];
    }
    // Drain transient AppKit objects before asking the allocator to return idle pages.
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

- (NSDictionary *)handleUtility:(NSDictionary *)args {
    NSString *surface = args[@"surface"];
    BOOL canvas = [surface isEqual:@"canvas"];
    BOOL hud = [surface isEqual:@"diagnostics"];
    if (!canvas && !hud && ![surface isEqual:@"notes"]) return @{@"ok": @NO};
    NSString *key = canvas ? [@"canvas:" stringByAppendingString:args[@"id"] ?: @""] : surface;
    KlausUtilityPanel *panel = self.utilities[key];
    if (![args[@"visible"] boolValue]) {
        [panel close];
        [self.utilities removeObjectForKey:key];
        return @{@"ok": @YES, @"visible": @NO};
    }
    NSRect area = PrimaryGlobalScreen().visibleFrame;
    NSRect frame = hud ? NSMakeRect(NSMinX(area)+14, NSMinY(area)+14, 342, 188)
                       : NSMakeRect(NSMaxX(area)-364, NSMaxY(area)-494, 340, 430);
    if (canvas) {
        frame = ScreenRectFromTopLeft(NSMakeRect([args[@"x"] doubleValue], [args[@"y"] doubleValue],
            MAX(120, [args[@"width"] doubleValue]), MAX(90, [args[@"height"] doubleValue])), nil);
    }
    BOOL capture = [args[@"captureVisible"] boolValue];
    if (!panel) {
        if (!self.utilities) self.utilities = [NSMutableDictionary dictionary];
        if (self.utilities.count >= 34) return @{@"ok": @NO};
        panel = [[KlausUtilityPanel alloc] initWithContentRect:frame
            styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel
            backing:NSBackingStoreBuffered defer:NO];
        panel.releasedWhenClosed = NO;
        ConfigureNonActivatingPanel(panel, hud, capture);
        panel.movableByWindowBackground = !hud;
        panel.contentView.wantsLayer = YES;
        panel.contentView.layer.cornerRadius = 14;
        panel.contentView.layer.masksToBounds = YES;
        if (canvas) panel.level = NSScreenSaverWindowLevel;
        self.utilities[key] = panel;
    } else if (canvas) {
        [panel setFrame:frame display:NO];
    }
    panel.sharingType = capture ? NSWindowSharingReadOnly : NSWindowSharingNone;
    [panel render:args];
    if (!panel.visible) KlausShowOverlayPanel(panel, hud);
    return @{@"ok": @YES, @"visible": @(panel.visible), @"windowNumber": @(panel.windowNumber),
             @"sharingNone": panel.sharingType == NSWindowSharingNone ? @YES : @NO, @"count": @(self.utilities.count)};
}

- (void)shutdownPanels {
    [self finishFlight];
    for (KlausUtilityPanel *panel in self.utilities.allValues) [panel close];
    [self.utilities removeAllObjects];
    [[NSWorkspace sharedWorkspace].notificationCenter removeObserver:self];
    [self closeAll];
    if (self.confirmKeyMonitor) {
        [NSEvent removeMonitor:self.confirmKeyMonitor];
        self.confirmKeyMonitor = nil;
    }
    [self stopGuideHoverMonitors];
    [self.islandHaloView destroyDrawableBacking];
    [self.pointerView destroyDrawableBacking];
    [self.guideInkView destroyDrawableBacking];
    [self.answerPanel close];
    self.answerPanel = nil;
    self.inputDots = nil;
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
            @"overlayUtility",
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
        } else if ([method isEqualToString:@"overlayUtility"]) {
            result = [mgr handleUtility:args];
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
