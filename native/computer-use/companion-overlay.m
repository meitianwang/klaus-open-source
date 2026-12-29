#import "companion-overlay.h"

#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Metal/Metal.h>
#import <QuartzCore/QuartzCore.h>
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
+ (instancetype)shared;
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
            return self;
        }
        MTLCompileOptions *opts = [[MTLCompileOptions alloc] init];
        self.library = [self.device newLibraryWithSource:msl options:opts error:&err];
    }
    if (!self.library) {
        self.compileError = err.localizedDescription ?: @"Metal library compile failed";
        return self;
    }
    self.haloPipeline = [self buildPipelineWithVertex:@"haloVertex" fragment:@"haloFragment" error:&err];
    if (!self.haloPipeline) { self.compileError = err.localizedDescription; return self; }
    self.motionBlurPipeline = [self buildPipelineWithVertex:@"motionBlurVertex" fragment:@"motionBlurFragment" error:&err];
    if (!self.motionBlurPipeline) { self.compileError = err.localizedDescription; return self; }
    self.inkTrailPipeline = [self buildPipelineWithVertex:@"inkTrailVertex" fragment:@"inkTrailFragment" error:&err];
    if (!self.inkTrailPipeline) { self.compileError = err.localizedDescription; return self; }
    self.receiptCardPipeline = [self buildPipelineWithVertex:@"receiptCardVertex" fragment:@"receiptCardFragment" error:&err];
    if (!self.receiptCardPipeline) { self.compileError = err.localizedDescription; return self; }
    // Release intermediate MTLLibrary IR once all 4 pipeline states are compiled.
    self.library = nil;
    malloc_zone_pressure_relief(NULL, 0);
    self.ready = YES;
    return self;
}

- (NSDictionary *)statusDictionary {
    return @{
        @"available": self.device ? @YES : @NO,
        @"deviceName": self.device.name ?: @"",
        @"shadersCompiled": self.ready ? @YES : @NO,
        @"pipelines": @{
            @"halo": self.haloPipeline ? @YES : @NO,
            @"motionBlur": self.motionBlurPipeline ? @YES : @NO,
            @"inkTrail": self.inkTrailPipeline ? @YES : @NO,
            @"receiptCard": self.receiptCardPipeline ? @YES : @NO,
        },
        @"compileError": self.compileError ?: @"",
    };
}
@end

// ---------------------------------------------------------------------------
// Metal-backed NSView base with offscreen PNG readback support
// ---------------------------------------------------------------------------

@interface KlausMetalView : NSView
@property(nonatomic, strong, readonly) CAMetalLayer *metalLayer;
@property(nonatomic, assign) NSUInteger framesRendered;
@property(nonatomic, assign) CGFloat maxRenderScale;
- (void)encodeIntoCommandBuffer:(id<MTLCommandBuffer>)cmd texture:(id<MTLTexture>)texture width:(NSUInteger)w height:(NSUInteger)h;
- (void)drawNow;
- (void)releaseDrawableBacking;
- (nullable NSData *)renderSnapshotPngData;
@end

@implementation KlausMetalView
- (instancetype)initWithFrame:(NSRect)frameRect {
    self = [super initWithFrame:frameRect];
    if (!self) return nil;
    self.maxRenderScale = 1.5;
    self.wantsLayer = YES;
    CAMetalLayer *ml = [CAMetalLayer layer];
    ml.device = [KlausMetalRegistry shared].device;
    ml.pixelFormat = MTLPixelFormatBGRA8Unorm;
    ml.opaque = NO;
    ml.framebufferOnly = YES;
    ml.maximumDrawableCount = 2;
    CGFloat s = NSScreen.mainScreen.backingScaleFactor ?: 2.0;
    ml.contentsScale = MIN(s, self.maxRenderScale);
    self.layer = ml;
    return self;
}

- (CAMetalLayer *)metalLayer {
    return (CAMetalLayer *)self.layer;
}

- (void)setFrameSize:(NSSize)newSize {
    [super setFrameSize:newSize];
    CGFloat rawScale = self.window.backingScaleFactor ?: NSScreen.mainScreen.backingScaleFactor ?: 2.0;
    CGFloat scale = MIN(rawScale, self.maxRenderScale > 0.0 ? self.maxRenderScale : 2.0);
    self.metalLayer.contentsScale = scale;
    self.metalLayer.drawableSize = CGSizeMake(MAX(1.0, floor(newSize.width * scale)), MAX(1.0, floor(newSize.height * scale)));
}

- (void)encodeIntoCommandBuffer:(id<MTLCommandBuffer>)cmd texture:(id<MTLTexture>)texture width:(NSUInteger)w height:(NSUInteger)h {
    (void)cmd; (void)texture; (void)w; (void)h;
}

- (void)releaseDrawableBacking {
    self.metalLayer.drawableSize = CGSizeMake(1.0, 1.0);
    self.metalLayer.contents = nil;
    self.metalLayer.device = nil;
}

- (void)drawNow {
    @autoreleasepool {
        KlausMetalRegistry *reg = [KlausMetalRegistry shared];
        if (!reg.ready || !reg.device) return;
        if (!self.metalLayer.device) {
            self.metalLayer.device = reg.device;
        }
        CGFloat rawScale = self.window.backingScaleFactor ?: NSScreen.mainScreen.backingScaleFactor ?: 2.0;
        CGFloat scale = MIN(rawScale, self.maxRenderScale > 0.0 ? self.maxRenderScale : 2.0);
        CGSize sz = self.bounds.size;
        if (sz.width < 1.0 || sz.height < 1.0) return;
        self.metalLayer.contentsScale = scale;
        self.metalLayer.drawableSize = CGSizeMake(floor(sz.width * scale), floor(sz.height * scale));
        id<CAMetalDrawable> drawable = [self.metalLayer nextDrawable];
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
    if (!reg.ready || !reg.device) return nil;
    CGFloat rawScale = self.window.backingScaleFactor ?: 2.0;
    CGFloat scale = MIN(rawScale, self.maxRenderScale > 0.0 ? self.maxRenderScale : 2.0);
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
// 1. Companion Island (Halo shader + NSVisualEffectView + spring morph + buttons)
// ---------------------------------------------------------------------------

@interface KlausHaloView : KlausMetalView
@property(nonatomic, assign) float timeSec;
@property(nonatomic, assign) float audioLevel;
@property(nonatomic, assign) float cornerRadius;
@property(nonatomic, assign) BOOL darkTheme;
@property(nonatomic, assign) BOOL reducedMotion;
@property(nonatomic, assign) int phaseCode;
@property(nonatomic, assign) simd_float4 primaryColor;
@property(nonatomic, assign) simd_float4 accentColor;
@property(nonatomic, strong) NSArray<NSNumber *> *bars;
@end

@implementation KlausHaloView
- (void)encodeIntoCommandBuffer:(id<MTLCommandBuffer>)cmd texture:(id<MTLTexture>)texture width:(NSUInteger)w height:(NSUInteger)h {
    KlausMetalRegistry *reg = [KlausMetalRegistry shared];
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
@end

@implementation KlausInkView
- (instancetype)initWithFrame:(NSRect)frameRect {
    self = [super initWithFrame:frameRect];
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
    u.segmentCount = (float)MIN(self.segmentCount, (NSUInteger)256);
    u.reducedMotion = self.reducedMotion ? 1.0f : 0.0f;
    u.darkTheme = self.darkTheme ? 1.0f : 0.0f;

    KlausInkSegmentGPU dummy;
    memset(&dummy, 0, sizeof(dummy));
    const void *segPtr = self.segmentCount > 0 ? self.segmentsBuffer.bytes : &dummy;
    NSUInteger segLen = self.segmentCount > 0 ? self.segmentsBuffer.length : sizeof(dummy);

    MTLRenderPassDescriptor *rpd = [MTLRenderPassDescriptor renderPassDescriptor];
    rpd.colorAttachments[0].texture = texture;
    rpd.colorAttachments[0].loadAction = MTLLoadActionClear;
    rpd.colorAttachments[0].storeAction = MTLStoreActionStore;
    rpd.colorAttachments[0].clearColor = MTLClearColorMake(0, 0, 0, 0);
    id<MTLRenderCommandEncoder> enc = [cmd renderCommandEncoderWithDescriptor:rpd];
    [enc setRenderPipelineState:reg.inkTrailPipeline];
    [enc setFragmentBytes:&u length:sizeof(u) atIndex:0];
    id<MTLBuffer> buf = [reg.device newBufferWithBytes:segPtr length:segLen options:MTLResourceStorageModeShared];
    [enc setFragmentBuffer:buf offset:0 atIndex:1];
    [enc drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:6];
    [enc endEncoding];
    (void)w; (void)h;
}
@end

// ---------------------------------------------------------------------------
// 4. Receipt Card View (3D perspective fold/unfold ReceiptCard Metal shader)
// ---------------------------------------------------------------------------

@interface KlausReceiptView : KlausMetalView
@property(nonatomic, assign) float foldProgress;
@property(nonatomic, assign) float targetFoldProgress;
@property(nonatomic, assign) float timeSec;
@property(nonatomic, assign) BOOL darkTheme;
@property(nonatomic, assign) BOOL reducedMotion;
@property(nonatomic, weak, nullable) id clickTarget;
@property(nonatomic, assign, nullable) SEL clickAction;
@end

@implementation KlausReceiptView
- (void)mouseUp:(NSEvent *)event {
    NSPoint p = [self convertPoint:event.locationInWindow fromView:nil];
    if (NSPointInRect(p, self.bounds) && self.clickTarget && self.clickAction) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Warc-performSelector-leaks"
        [self.clickTarget performSelector:self.clickAction withObject:self];
#pragma clang diagnostic pop
    }
}
- (void)encodeIntoCommandBuffer:(id<MTLCommandBuffer>)cmd texture:(id<MTLTexture>)texture width:(NSUInteger)w height:(NSUInteger)h {
    KlausMetalRegistry *reg = [KlausMetalRegistry shared];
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
}
@end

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

// Crisp vector icon view for standard companion symbols (avoids mapping Apple's ~5 MB
// SFSymbols Assets.car archive for built-in glyphs while falling back to SF Symbols for
// custom symbol names).
@interface KlausSymbolBadgeView : NSView
@property(nonatomic, copy) NSString *symbolName;
@property(nonatomic, strong) NSColor *tintColor;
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

- (void)drawRect:(NSRect)dirtyRect {
    (void)dirtyRect;
    NSRect b = self.bounds;
    CGFloat w = b.size.width, h = b.size.height;
    NSColor *col = self.tintColor ?: [NSColor colorWithRed:0.12 green:0.50 blue:0.96 alpha:1.0];
    [col setStroke];
    [col setFill];

    NSString *sym = self.symbolName ?: @"hand.tap.fill";
    if ([sym isEqualToString:@"app.badge.checkmark"]) {
        NSBezierPath *rounded = [NSBezierPath bezierPathWithRoundedRect:NSInsetRect(b, 3, 3) xRadius:7 yRadius:7];
        [[col colorWithAlphaComponent:0.16] setFill];
        [rounded fill];
        rounded.lineWidth = 1.8;
        [rounded stroke];
        NSBezierPath *chk = [NSBezierPath bezierPath];
        chk.lineWidth = 2.2;
        chk.lineCapStyle = NSLineCapStyleRound;
        chk.lineJoinStyle = NSLineJoinStyleRound;
        [chk moveToPoint:NSMakePoint(w * 0.28, h * 0.50)];
        [chk lineToPoint:NSMakePoint(w * 0.44, h * 0.34)];
        [chk lineToPoint:NSMakePoint(w * 0.72, h * 0.66)];
        [chk stroke];
        return;
    }
    if ([sym isEqualToString:@"arrow.up.right"]) {
        NSBezierPath *p = [NSBezierPath bezierPath];
        p.lineWidth = 2.0;
        p.lineCapStyle = NSLineCapStyleRound;
        p.lineJoinStyle = NSLineJoinStyleRound;
        [p moveToPoint:NSMakePoint(w * 0.24, h * 0.24)];
        [p lineToPoint:NSMakePoint(w * 0.76, h * 0.76)];
        [p moveToPoint:NSMakePoint(w * 0.38, h * 0.76)];
        [p lineToPoint:NSMakePoint(w * 0.76, h * 0.76)];
        [p lineToPoint:NSMakePoint(w * 0.76, h * 0.38)];
        [p stroke];
        return;
    }
    if ([sym isEqualToString:@"checkmark.circle.fill"]) {
        NSBezierPath *c = [NSBezierPath bezierPathWithOvalInRect:NSInsetRect(b, 1.5, 1.5)];
        [c fill];
        [[NSColor whiteColor] setStroke];
        NSBezierPath *chk = [NSBezierPath bezierPath];
        chk.lineWidth = 1.8;
        chk.lineCapStyle = NSLineCapStyleRound;
        chk.lineJoinStyle = NSLineJoinStyleRound;
        [chk moveToPoint:NSMakePoint(w * 0.28, h * 0.50)];
        [chk lineToPoint:NSMakePoint(w * 0.44, h * 0.34)];
        [chk lineToPoint:NSMakePoint(w * 0.72, h * 0.66)];
        [chk stroke];
        return;
    }
    // Default tap / pointer target glyph (hand.tap.fill / cursorarrow.click / sparkles)
    NSBezierPath *outer = [NSBezierPath bezierPathWithOvalInRect:NSInsetRect(b, 2.0, 2.0)];
    outer.lineWidth = 1.6;
    [[col colorWithAlphaComponent:0.18] setFill];
    [outer fill];
    [outer stroke];
    NSBezierPath *inner = [NSBezierPath bezierPathWithOvalInRect:NSInsetRect(b, w * 0.32, h * 0.32)];
    [col setFill];
    [inner fill];
}
@end

static NSFont *KlausTitleFont(void) {
    static NSFont *font = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ font = [NSFont systemFontOfSize:13.0 weight:NSFontWeightSemibold]; });
    return font;
}

static NSFont *KlausBodyFont(void) {
    static NSFont *font = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ font = [NSFont systemFontOfSize:11.5 weight:NSFontWeightMedium]; });
    return font;
}

// Lightweight CoreText CATextLayer label view (avoids NSTextFieldCell, NSTextInputContext,
// SCIM input-method loaders, and AppKit cell appearance overhead).
@interface KlausTextView : NSView
@property(nonatomic, assign) NSInteger tag;
@property(nonatomic, strong, readonly) CATextLayer *textLayer;
@property(nonatomic, copy) NSString *stringValue;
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
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    _textLayer.string = _stringValue;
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
@interface KlausPillButton : NSView
@property(nonatomic, assign) NSInteger tag;
@property(nonatomic, strong) KlausTextView *labelField;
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

    KlausTextView *lbl = [KlausTextView labelWithString:title ?: @""];
    lbl.alignmentMode = kCAAlignmentCenter;
    lbl.font = KlausBodyFont();
    lbl.autoresizingMask = NSViewWidthSizable;
    [self addSubview:lbl];
    self.labelField = lbl;
    [self applyThemeDark:NO];
    return self;
}

- (void)setFrame:(NSRect)frame {
    [super setFrame:frame];
    self.labelField.frame = NSMakeRect(4.0, floor((frame.size.height - 16.0) * 0.5), MAX(8.0, frame.size.width - 8.0), 16.0);
}

- (void)setTitle:(NSString *)title {
    self.labelField.stringValue = title ?: @"";
}

- (void)applyThemeDark:(BOOL)dark {
    self.darkTheme = dark;
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    if (self.primary) {
        self.layer.backgroundColor = [NSColor colorWithRed:0.12 green:0.50 blue:0.96 alpha:0.95].CGColor;
        self.layer.borderColor = [NSColor colorWithRed:0.28 green:0.64 blue:1.0 alpha:0.65].CGColor;
        self.labelField.textColor = [NSColor whiteColor];
    } else if (self.danger) {
        self.layer.backgroundColor = (dark
            ? [NSColor colorWithRed:0.86 green:0.22 blue:0.24 alpha:0.30]
            : [NSColor colorWithRed:0.86 green:0.20 blue:0.22 alpha:0.12]).CGColor;
        self.layer.borderColor = (dark
            ? [NSColor colorWithRed:1.0 green:0.42 blue:0.44 alpha:0.42]
            : [NSColor colorWithRed:0.86 green:0.20 blue:0.22 alpha:0.28]).CGColor;
        self.labelField.textColor = dark
            ? [NSColor colorWithRed:1.0 green:0.58 blue:0.60 alpha:1.0]
            : [NSColor colorWithRed:0.78 green:0.14 blue:0.16 alpha:1.0];
    } else {
        self.layer.backgroundColor = (dark
            ? [NSColor colorWithWhite:1.0 alpha:0.12]
            : [NSColor colorWithWhite:0.0 alpha:0.06]).CGColor;
        self.layer.borderColor = (dark
            ? [NSColor colorWithWhite:1.0 alpha:0.20]
            : [NSColor colorWithWhite:0.0 alpha:0.14]).CGColor;
        self.labelField.textColor = dark ? [NSColor colorWithWhite:0.95 alpha:1.0] : [NSColor colorWithWhite:0.14 alpha:1.0];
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

// ---------------------------------------------------------------------------
// Unified Native AppKit + Metal Overlay Manager (demand-driven CVDisplayLink)
// ---------------------------------------------------------------------------

@interface KlausOverlayManager : NSObject {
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
@property(nonatomic, strong, nullable) NSView *islandContainer;
@property(nonatomic, strong, nullable) KlausHaloView *islandHaloView;
@property(nonatomic, strong, nullable) KlausTextView *islandLabel;
@property(nonatomic, strong, nullable) KlausPillButton *islandPauseBtn;
@property(nonatomic, strong, nullable) KlausPillButton *islandStopBtn;
@property(nonatomic, assign) BOOL islandActive;
@property(nonatomic, assign) BOOL islandAnimating;
@property(nonatomic, copy) NSString *islandPhase;

@property(nonatomic, strong, nullable) NSPanel *receiptPanel;
@property(nonatomic, strong, nullable) KlausReceiptView *receiptView;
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

// Surface 4: Confirm Pill
@property(nonatomic, strong, nullable) NSPanel *confirmPanel;
@property(nonatomic, strong, nullable) NSView *confirmContainer;
@property(nonatomic, strong, nullable) CALayer *confirmRingLayer;
@property(nonatomic, strong, nullable) KlausTextView *confirmTitle;
@property(nonatomic, strong, nullable) KlausTextView *confirmTimerLabel;
@property(nonatomic, copy, nullable) NSString *confirmRequestId;
@property(nonatomic, assign) CFTimeInterval confirmDeadline;
@property(nonatomic, assign) double confirmDurationSec;
@property(nonatomic, assign) BOOL confirmActive;
@property(nonatomic, assign) BOOL confirmDarkTheme;
@property(nonatomic, strong, nullable) id confirmKeyMonitor;

// Surface 5: Permission Guide
@property(nonatomic, strong, nullable) NSPanel *permPanel;
@property(nonatomic, strong, nullable) NSView *permContainer;
@property(nonatomic, strong, nullable) KlausTextView *permTitle;
@property(nonatomic, strong, nullable) KlausTextView *permSubtitle;
@property(nonatomic, strong, nullable) KlausTextView *permStatusLabel;
@property(nonatomic, strong, nullable) KlausDraggableAppView *permDragView;
@property(nonatomic, copy, nullable) NSString *permFocusedKind;
@property(nonatomic, assign) BOOL permActive;

+ (instancetype)shared;
- (void)tickOnMainThread;
- (void)hideConfirmPill;
@end

static void KlausUpdateConfirmRingLayer(CALayer *layer, CGFloat progress, BOOL dark) {
    if (!layer) return;
    const size_t px = 48;
    CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
    CGContextRef ctx = CGBitmapContextCreate(NULL, px, px, 8, px * 4, cs, (CGBitmapInfo)kCGImageAlphaPremultipliedLast);
    CGColorSpaceRelease(cs);
    if (!ctx) return;
    CGContextClearRect(ctx, CGRectMake(0, 0, px, px));
    CGContextSetLineWidth(ctx, 4.8);
    CGContextSetLineCap(ctx, kCGLineCapRound);
    if (dark) {
        CGContextSetRGBStrokeColor(ctx, 1.0, 1.0, 1.0, 0.18);
    } else {
        CGContextSetRGBStrokeColor(ctx, 0.0, 0.0, 0.0, 0.12);
    }
    CGContextAddArc(ctx, 24.0, 24.0, 19.0, 0.0, M_PI * 2.0, 0);
    CGContextStrokePath(ctx);

    CGFloat clamped = fmin(1.0, fmax(0.0, progress));
    if (clamped > 0.005) {
        if (dark) {
            CGContextSetRGBStrokeColor(ctx, 0.32, 0.72, 1.0, 1.0);
        } else {
            CGContextSetRGBStrokeColor(ctx, 0.10, 0.48, 0.96, 1.0);
        }
        CGContextAddArc(ctx, 24.0, 24.0, 19.0, M_PI_2, M_PI_2 - M_PI * 2.0 * clamped, 1);
        CGContextStrokePath(ctx);
    }
    CGImageRef img = CGBitmapContextCreateImage(ctx);
    CGContextRelease(ctx);
    if (img) {
        layer.contents = (__bridge_transfer id)img;
    }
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
    self.guidePlatterViews = [NSMutableArray array];
    return self;
}

- (BOOL)needsAnimationTick {
    if (self.pointerActive && self.pointerView.animating) return YES;
    if (self.islandActive && self.islandAnimating && !self.reducedMotion) return YES;
    if (self.receiptActive && fabsf(self.receiptView.targetFoldProgress - self.receiptView.foldProgress) > 0.005f) return YES;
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
    if (self.islandActive && self.islandAnimating && self.islandHaloView) {
        self.islandHaloView.timeSec += dt;
        [self.islandHaloView drawNow];
        renderedAny = YES;
    }
    if (self.receiptActive && self.receiptView) {
        float diff = self.receiptView.targetFoldProgress - self.receiptView.foldProgress;
        if (fabsf(diff) > 0.005f) {
            self.receiptView.foldProgress += diff * fminf(1.0f, dt * 11.0f);
            self.receiptView.timeSec += dt;
            [self.receiptView drawNow];
            renderedAny = YES;
        }
    }
    if (self.confirmActive && self.confirmDeadline > 0) {
        double rem = fmax(0.0, self.confirmDeadline - now);
        self.confirmTimerLabel.stringValue = [NSString stringWithFormat:@"%.1fs · Tab", rem];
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

- (void)onIslandPauseClicked:(id)sender {
    (void)sender;
    NSString *action = [self.islandPhase isEqualToString:@"paused"] ? @"resume" : @"pause";
    EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"companionIsland", @"action": action});
}

- (void)onIslandStopClicked:(id)sender {
    (void)sender;
    EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"companionIsland", @"action": @"stop"});
}

- (void)ensureIslandPanelWithCaptureVisible:(BOOL)captureVisible {
    if (!self.islandPanel) {
        NSPanel *p = [[NSPanel alloc] initWithContentRect:NSMakeRect(0, 0, 440, 56)
            styleMask:(NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel)
            backing:NSBackingStoreBuffered defer:NO];
        ConfigureNonActivatingPanel(p, NO, captureVisible);
        p.hasShadow = NO;
        NSView *box = [[NSView alloc] initWithFrame:p.contentView.bounds];
        box.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        box.wantsLayer = YES;
        box.layer.backgroundColor = [NSColor clearColor].CGColor;
        box.layer.cornerRadius = 26.0;
        box.layer.masksToBounds = YES;
        p.contentView = box;

        KlausHaloView *halo = [[KlausHaloView alloc] initWithFrame:box.bounds];
        halo.maxRenderScale = 1.0;
        halo.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        [box addSubview:halo];

        KlausTextView *lbl = [KlausTextView labelWithString:@"Screen Companion"];
        lbl.font = KlausTitleFont();
        lbl.frame = NSMakeRect(148, 17, 174, 20);
        [box addSubview:lbl];

        KlausPillButton *pauseBtn = [[KlausPillButton alloc] initWithTitle:@"Pause" target:self action:@selector(onIslandPauseClicked:)];
        pauseBtn.frame = NSMakeRect(326, 14, 52, 26);
        [box addSubview:pauseBtn];

        KlausPillButton *stopBtn = [[KlausPillButton alloc] initWithTitle:@"Stop" target:self action:@selector(onIslandStopClicked:)];
        stopBtn.danger = YES;
        stopBtn.frame = NSMakeRect(382, 14, 48, 26);
        [box addSubview:stopBtn];

        self.islandPanel = p;
        self.islandContainer = box;
        self.islandHaloView = halo;
        self.islandLabel = lbl;
        self.islandPauseBtn = pauseBtn;
        self.islandStopBtn = stopBtn;
    } else {
        self.islandPanel.sharingType = captureVisible ? NSWindowSharingReadOnly : NSWindowSharingNone;
    }
}

- (NSDictionary *)handleCompanionIsland:(NSDictionary *)args {
    BOOL visible = args[@"visible"] ? [args[@"visible"] boolValue] : YES;
    if (!visible) {
        [self.islandPanel orderOut:nil];
        [self.islandHaloView releaseDrawableBacking];
        self.islandActive = NO;
        self.islandAnimating = NO;
        [self updateDisplayLinkState];
        return @{@"ok": @YES, @"visible": @NO, @"sharingNone": @YES};
    }
    NSString *theme = [args[@"theme"] isKindOfClass:NSString.class] ? args[@"theme"] : self.themePref;
    self.themePref = theme;
    BOOL dark = IsDarkThemeForPreference(theme);
    BOOL reduced = EffectiveReducedMotion(args[@"reducedMotion"]);
    self.reducedMotion = reduced;
    BOOL captureVisible = [args[@"captureVisible"] boolValue];

    if (self.receiptPanel) {
        [self.receiptView releaseDrawableBacking];
        [self.receiptPanel close];
        self.receiptPanel = nil;
        self.receiptView = nil;
        self.receiptActive = NO;
    }
    [self ensureIslandPanelWithCaptureVisible:captureVisible];

    NSString *form = [args[@"form"] isKindOfClass:NSString.class] ? args[@"form"] : @"collapsed";
    CGFloat w = [form isEqualToString:@"orb"] ? 68.0 : ([form isEqualToString:@"expanded"] ? 540.0 : 488.0);
    CGFloat h = [form isEqualToString:@"orb"] ? 68.0 : ([form isEqualToString:@"expanded"] ? 92.0 : 56.0);
    NSScreen *scr = PrimaryGlobalScreen();
    NSRect wa = scr ? scr.visibleFrame : NSMakeRect(0, 0, 1440, 900);
    CGFloat x = NSMinX(wa) + (NSWidth(wa) - w) * 0.5;
    CGFloat y = NSMaxY(wa) - h - 12.0;
    if ([args[@"x"] isKindOfClass:NSNumber.class] && [args[@"y"] isKindOfClass:NSNumber.class]) {
        NSRect converted = ScreenRectFromTopLeft(NSMakeRect([args[@"x"] doubleValue], [args[@"y"] doubleValue], w, h), nil);
        x = converted.origin.x;
        y = converted.origin.y;
    }

    // Theme colors are applied explicitly via Metal uniforms and CALayer/textColor properties.
    self.islandContainer.layer.cornerRadius = [form isEqualToString:@"orb"] ? 34.0 : 26.0;

    if (!reduced && self.islandActive) {
        [NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
            ctx.duration = 0.22;
            ctx.timingFunction = [CAMediaTimingFunction functionWithControlPoints:0.22f :1.0f :0.36f :1.0f];
            [[self.islandPanel animator] setFrame:NSMakeRect(x, y, w, h) display:YES];
        } completionHandler:nil];
    } else {
        [self.islandPanel setFrame:NSMakeRect(x, y, w, h) display:YES];
    }

    NSString *phase = [args[@"phase"] isKindOfClass:NSString.class] ? args[@"phase"] : @"controlling";
    self.islandPhase = phase;
    int phaseCode = 0;
    simd_float4 primary = simd_make_float4(0.14f, 0.55f, 0.98f, 1.0f);
    simd_float4 accent = simd_make_float4(0.36f, 0.80f, 1.0f, 1.0f);
    if ([phase isEqualToString:@"listening"]) { phaseCode = 1; primary = simd_make_float4(0.06f, 0.72f, 0.95f, 1.0f); }
    else if ([phase isEqualToString:@"thinking"]) { phaseCode = 2; primary = simd_make_float4(0.45f, 0.44f, 0.96f, 1.0f); }
    else if ([phase isEqualToString:@"controlling"]) { phaseCode = 3; primary = simd_make_float4(0.12f, 0.56f, 0.98f, 1.0f); }
    else if ([phase isEqualToString:@"paused"]) { phaseCode = 4; primary = simd_make_float4(0.95f, 0.62f, 0.08f, 1.0f); accent = simd_make_float4(0.98f, 0.78f, 0.24f, 1.0f); }

    self.islandHaloView.frame = self.islandContainer.bounds;
    self.islandHaloView.cornerRadius = [form isEqualToString:@"orb"] ? 34.0f : 26.0f;
    self.islandHaloView.darkTheme = dark;
    self.islandHaloView.reducedMotion = reduced;
    self.islandHaloView.phaseCode = phaseCode;
    self.islandHaloView.primaryColor = primary;
    self.islandHaloView.accentColor = accent;
    self.islandHaloView.audioLevel = [args[@"audioLevel"] isKindOfClass:NSNumber.class] ? [args[@"audioLevel"] floatValue] : 0.35f;
    if ([args[@"bars"] isKindOfClass:NSArray.class]) {
        self.islandHaloView.bars = args[@"bars"];
    } else {
        self.islandHaloView.bars = @[@0.24, @0.42, @0.72, @0.55, @0.86, @0.64, @0.90, @0.58, @0.74, @0.45, @0.62, @0.30];
    }

    BOOL showControls = ![form isEqualToString:@"orb"];
    self.islandLabel.hidden = !showControls;
    self.islandPauseBtn.hidden = !showControls;
    self.islandStopBtn.hidden = !showControls;
    NSString *labelText = [args[@"label"] isKindOfClass:NSString.class] ? args[@"label"] : @"Screen Companion";
    BOOL hasCjk = NO;
    for (NSUInteger i = 0; i < labelText.length; i++) {
        if ([labelText characterAtIndex:i] >= 0x4E00) { hasCjk = YES; break; }
    }
    self.islandLabel.stringValue = labelText;
    self.islandLabel.textColor = dark ? [NSColor colorWithWhite:0.96 alpha:1.0] : [NSColor colorWithWhite:0.12 alpha:1.0];
    self.islandLabel.frame = NSMakeRect(142, (h - 20.0) * 0.5, MAX(60.0, w - 266.0), 20.0);
    [self.islandPauseBtn setTitle:[phase isEqualToString:@"paused"]
        ? (hasCjk ? @"继续" : @"Resume")
        : (hasCjk ? @"暂停" : @"Pause")];
    [self.islandStopBtn setTitle:hasCjk ? @"停止" : @"Stop"];
    [self.islandPauseBtn applyThemeDark:dark];
    [self.islandStopBtn applyThemeDark:dark];
    self.islandPauseBtn.frame = NSMakeRect(w - 118.0, (h - 26.0) * 0.5, 56.0, 26.0);
    self.islandStopBtn.frame = NSMakeRect(w - 58.0, (h - 26.0) * 0.5, 48.0, 26.0);

    [self.islandPanel orderFrontRegardless];
    self.islandActive = YES;
    self.islandAnimating = [args[@"animate"] isKindOfClass:NSNumber.class] ? [args[@"animate"] boolValue] : NO;
    [self.islandHaloView drawNow];
    [self updateDisplayLinkState];

    return @{
        @"ok": @YES,
        @"visible": @YES,
        @"windowNumber": @(self.islandPanel.windowNumber),
        @"sharingNone": (self.islandPanel.sharingType == NSWindowSharingNone) ? @YES : @NO,
        @"nonActivating": ((self.islandPanel.styleMask & NSWindowStyleMaskNonactivatingPanel) != 0) ? @YES : @NO,
        @"darkTheme": dark ? @YES : @NO,
        @"reducedMotion": reduced ? @YES : @NO,
    };
}

// --- Surface 1B: 3D Receipt Card ---

- (void)onReceiptClicked:(id)sender {
    (void)sender;
    self.receiptDismissGen += 1;
    [self.receiptPanel orderOut:nil];
    [self.receiptView releaseDrawableBacking];
    self.receiptActive = NO;
    [self updateDisplayLinkState];
    EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"receiptCard", @"action": @"dismiss"});
}

- (NSDictionary *)handleReceiptCard:(NSDictionary *)args {
    BOOL visible = args[@"visible"] ? [args[@"visible"] boolValue] : YES;
    if (!visible) {
        self.receiptDismissGen += 1;
        [self.receiptPanel orderOut:nil];
        [self.receiptView releaseDrawableBacking];
        self.receiptActive = NO;
        [self updateDisplayLinkState];
        return @{@"ok": @YES, @"visible": @NO};
    }
    NSString *theme = [args[@"theme"] isKindOfClass:NSString.class] ? args[@"theme"] : self.themePref;
    BOOL dark = IsDarkThemeForPreference(theme);
    BOOL reduced = EffectiveReducedMotion(args[@"reducedMotion"]);
    BOOL captureVisible = [args[@"captureVisible"] boolValue];

    if (self.islandPanel) {
        [self.islandHaloView releaseDrawableBacking];
        [self.islandPanel orderOut:nil];
        [self.islandPanel close];
        self.islandPanel = nil;
        self.islandHaloView = nil;
        self.islandActive = NO;
        self.islandAnimating = NO;
    }
    if (!self.receiptPanel) {
        NSPanel *p = [[NSPanel alloc] initWithContentRect:NSMakeRect(0, 0, 380, 124)
            styleMask:(NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel)
            backing:NSBackingStoreBuffered defer:NO];
        ConfigureNonActivatingPanel(p, NO, captureVisible);
        p.hasShadow = NO;
        KlausReceiptView *rv = [[KlausReceiptView alloc] initWithFrame:p.contentView.bounds];
        rv.maxRenderScale = 1.0;
        rv.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        rv.clickTarget = self;
        rv.clickAction = @selector(onReceiptClicked:);
        p.contentView = rv;

        KlausTextView *t = [KlausTextView labelWithString:@"Task Completed"];
        t.font = KlausTitleFont();
        t.frame = NSMakeRect(22, 82, 336, 20);
        [rv addSubview:t];

        KlausTextView *b = [KlausTextView labelWithString:@""];
        b.wrapped = YES;
        b.font = KlausBodyFont();
        b.frame = NSMakeRect(22, 22, 336, 54);
        [rv addSubview:b];

        self.receiptPanel = p;
        self.receiptView = rv;
        self.receiptTitle = t;
        self.receiptBody = b;
    } else {
        self.receiptPanel.sharingType = captureVisible ? NSWindowSharingReadOnly : NSWindowSharingNone;
    }

    NSScreen *scr = PrimaryGlobalScreen();
    NSRect wa = scr ? scr.visibleFrame : NSMakeRect(0, 0, 1440, 900);
    CGFloat w = 380.0, h = 124.0;
    CGFloat x = NSMinX(wa) + (NSWidth(wa) - w) * 0.5;
    CGFloat y = NSMaxY(wa) - h - 78.0;
    [self.receiptPanel setFrame:NSMakeRect(x, y, w, h) display:YES];
    self.receiptView.frame = self.receiptPanel.contentView.bounds;
    self.receiptView.darkTheme = dark;
    self.receiptView.reducedMotion = reduced;
    float fold = [args[@"foldProgress"] isKindOfClass:NSNumber.class] ? [args[@"foldProgress"] floatValue] : 1.0f;
    self.receiptView.targetFoldProgress = fold;
    self.receiptView.foldProgress = reduced ? fold : ([args[@"animate"] boolValue] ? 0.12f : fold);
    self.receiptTitle.stringValue = [args[@"title"] isKindOfClass:NSString.class] ? args[@"title"] : @"Completed · 4 steps (1.2s)";
    self.receiptBody.stringValue = [args[@"summary"] isKindOfClass:NSString.class] ? args[@"summary"] : @"Native 3D receipt card rendered via Metal.";
    self.receiptTitle.textColor = dark ? [NSColor colorWithWhite:0.96 alpha:1.0] : [NSColor colorWithWhite:0.12 alpha:1.0];
    self.receiptBody.textColor = dark ? [NSColor colorWithWhite:0.78 alpha:1.0] : [NSColor colorWithWhite:0.30 alpha:1.0];

    [self.receiptPanel orderFrontRegardless];
    self.receiptActive = YES;
    [self.receiptView drawNow];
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
            [s.receiptPanel orderOut:nil];
            [s.receiptView releaseDrawableBacking];
            s.receiptActive = NO;
            [s updateDisplayLinkState];
            EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"receiptCard", @"action": @"autoDismiss"});
        });
    }

    return @{
        @"ok": @YES,
        @"visible": @YES,
        @"windowNumber": @(self.receiptPanel.windowNumber),
        @"sharingNone": (self.receiptPanel.sharingType == NSWindowSharingNone) ? @YES : @NO,
        @"autoDismissMs": @(autoDismissMs),
    };
}

// --- Surface 2: Pointer Overlay ---

- (NSDictionary *)handlePointer:(NSDictionary *)args {
    BOOL visible = args[@"visible"] ? [args[@"visible"] boolValue] : YES;
    if (!visible) {
        [self.pointerPanel orderOut:nil];
        [self.pointerView releaseDrawableBacking];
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

    [self.pointerPanel orderFrontRegardless];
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
        for (NSView *v in self.guidePlatterViews) [v removeFromSuperview];
        [self.guidePlatterViews removeAllObjects];
        [self.guideInkView.segmentsBuffer setLength:0];
        self.guideInkView.segmentCount = 0;
        [self.guideInkView releaseDrawableBacking];
        [self.guidePanel orderOut:nil];
        [self.guidePanel close];
        self.guidePanel = nil;
        self.guideInkView = nil;
        self.guideActive = NO;
        [self updateDisplayLinkState];
        malloc_zone_pressure_relief(NULL, 0);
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
    // keeps Metal drawable memory low instead of allocating a full-display 4K surface.
    NSScreen *primary = PrimaryGlobalScreen();
    NSRect primaryFrame = primary ? primary.frame : NSMakeRect(0, 0, 1440, 900);
    CGRect topLeftBounds;
    if (minX <= maxX && minY <= maxY) {
        double pad = 56.0;
        double bx = floor(minX - pad);
        double by = floor(minY - pad);
        double bw = ceil((maxX - minX) + pad * 2.0);
        double bh = ceil((maxY - minY) + pad * 2.0);
        bw = fmax(220.0, fmin(bw, primaryFrame.size.width));
        bh = fmax(120.0, fmin(bh, primaryFrame.size.height));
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

    for (NSView *v in self.guidePlatterViews) [v removeFromSuperview];
    [self.guidePlatterViews removeAllObjects];

    for (NSDictionary *ps in platterSpecs) {
        NSString *label = ps[@"label"];
        NSString *symName = ps[@"symbol"];
        CGFloat lx = [ps[@"x"] doubleValue] - topLeftBounds.origin.x;
        CGFloat ly = [ps[@"y"] doubleValue] - topLeftBounds.origin.y;
        CGFloat pw = [ps[@"w"] doubleValue];
        CGFloat ph = [ps[@"h"] doubleValue];
        NSRect platterRect = NSMakeRect(lx, topLeftBounds.size.height - ly - ph, pw, ph);
        NSView *platter = [[NSView alloc] initWithFrame:platterRect];
        platter.wantsLayer = YES;
        platter.layer.cornerRadius = 14.0;
        platter.layer.masksToBounds = YES;
        platter.layer.borderWidth = 1.0;
        platter.layer.backgroundColor = (dark
            ? [NSColor colorWithRed:0.10 green:0.12 blue:0.17 alpha:0.90]
            : [NSColor colorWithRed:0.97 green:0.98 blue:1.0 alpha:0.94]).CGColor;
        platter.layer.borderColor = (dark
            ? [NSColor colorWithWhite:1.0 alpha:0.22]
            : [NSColor colorWithRed:0.15 green:0.24 blue:0.38 alpha:0.18]).CGColor;

        NSColor *iconTint = dark
            ? [NSColor colorWithRed:0.42 green:0.78 blue:1.0 alpha:1.0]
            : [NSColor colorWithRed:0.10 green:0.46 blue:0.92 alpha:1.0];
        if ([KlausSymbolBadgeView isBuiltInSymbol:symName]) {
            KlausSymbolBadgeView *badge = [[KlausSymbolBadgeView alloc] initWithFrame:NSMakeRect(10, 7, 18, 18)];
            badge.symbolName = symName;
            badge.tintColor = iconTint;
            [platter addSubview:badge];
        } else {
            NSImage *symImg = [NSImage imageWithSystemSymbolName:symName accessibilityDescription:nil];
            if (symImg) {
                NSImageView *iv = [[NSImageView alloc] initWithFrame:NSMakeRect(10, 7, 18, 18)];
                iv.image = symImg;
                iv.contentTintColor = iconTint;
                [platter addSubview:iv];
            }
        }
        KlausTextView *tf = [KlausTextView labelWithString:label];
        tf.font = KlausTitleFont();
        tf.textColor = dark ? [NSColor colorWithWhite:0.96 alpha:1.0] : [NSColor colorWithWhite:0.12 alpha:1.0];
        tf.frame = NSMakeRect(32, 7, pw - 40.0, 18);
        [platter addSubview:tf];

        [self.guideInkView addSubview:platter];
        [self.guidePlatterViews addObject:platter];
    }

    self.guideInkView.segmentsBuffer = segData;
    self.guideInkView.segmentCount = segCount;
    self.guideInkView.darkTheme = dark;
    self.guideInkView.reducedMotion = reduced;

    [self.guidePanel orderFrontRegardless];
    self.guideActive = YES;
    [self.guideInkView drawNow];
    [self updateDisplayLinkState];

    return @{
        @"ok": @YES,
        @"visible": @YES,
        @"windowNumber": @(self.guidePanel.windowNumber),
        @"segmentCount": @(segCount),
        @"platterCount": @(self.guidePlatterViews.count),
        @"boundsWidth": @(topLeftBounds.size.width),
        @"boundsHeight": @(topLeftBounds.size.height),
        @"sharingNone": (self.guidePanel.sharingType == NSWindowSharingNone) ? @YES : @NO,
        @"ignoresMouseEvents": self.guidePanel.ignoresMouseEvents ? @YES : @NO,
    };
}

// --- Surface 4: Compact Countdown Confirm Pill (NO hover-pause, NO Guardian card) ---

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
    [self.confirmPanel orderOut:nil];
    self.confirmActive = NO;
    self.confirmDeadline = 0;
    self.confirmRequestId = nil;
    [self updateDisplayLinkState];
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

    if (!self.confirmPanel) {
        NSPanel *p = [[NSPanel alloc] initWithContentRect:NSMakeRect(0, 0, 412, 48)
            styleMask:(NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel)
            backing:NSBackingStoreBuffered defer:NO];
        ConfigureNonActivatingPanel(p, NO, captureVisible);
        NSView *box = [[NSView alloc] initWithFrame:p.contentView.bounds];
        box.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        box.wantsLayer = YES;
        box.layer.cornerRadius = 22.0;
        box.layer.masksToBounds = YES;
        box.layer.borderWidth = 1.0;
        p.contentView = box;

        // Circular countdown progress ring rendered directly to a lightweight 2.3 KB CALayer bitmap.
        CALayer *ringLayer = [CALayer layer];
        ringLayer.frame = CGRectMake(13.0, 12.0, 24.0, 24.0);
        ringLayer.contentsScale = 2.0;
        [box.layer addSublayer:ringLayer];

        KlausTextView *t = [KlausTextView labelWithString:@"Click"];
        t.font = KlausTitleFont();
        t.frame = NSMakeRect(44, 14, 174, 18);
        [box addSubview:t];

        KlausTextView *tm = [KlausTextView labelWithString:@"3.0s · Tab"];
        tm.font = KlausBodyFont();
        tm.frame = NSMakeRect(224, 14, 76, 18);
        [box addSubview:tm];

        KlausPillButton *allow = [[KlausPillButton alloc] initWithTitle:@"Tab" target:self action:@selector(onConfirmAllowClicked:)];
        allow.tag = 601;
        allow.primary = YES;
        allow.frame = NSMakeRect(304, 11, 48, 26);
        [box addSubview:allow];

        KlausPillButton *deny = [[KlausPillButton alloc] initWithTitle:@"Esc" target:self action:@selector(onConfirmDenyClicked:)];
        deny.tag = 602;
        deny.frame = NSMakeRect(356, 11, 44, 26);
        [box addSubview:deny];

        self.confirmPanel = p;
        self.confirmContainer = box;
        self.confirmRingLayer = ringLayer;
        self.confirmTitle = t;
        self.confirmTimerLabel = tm;
    } else {
        self.confirmPanel.sharingType = captureVisible ? NSWindowSharingReadOnly : NSWindowSharingNone;
    }

    // Theme colors are applied explicitly via CALayer/textColor properties.
    self.confirmDarkTheme = dark;
    self.confirmContainer.layer.backgroundColor = (dark
        ? [NSColor colorWithRed:0.10 green:0.12 blue:0.16 alpha:0.92]
        : [NSColor colorWithRed:0.97 green:0.98 blue:1.0 alpha:0.95]).CGColor;
    self.confirmContainer.layer.borderColor = (dark
        ? [NSColor colorWithWhite:1.0 alpha:0.18]
        : [NSColor colorWithRed:0.16 green:0.24 blue:0.36 alpha:0.16]).CGColor;
    self.confirmTitle.textColor = dark ? [NSColor colorWithWhite:0.96 alpha:1.0] : [NSColor colorWithWhite:0.12 alpha:1.0];
    self.confirmTimerLabel.textColor = dark ? [NSColor colorWithWhite:0.74 alpha:1.0] : [NSColor colorWithWhite:0.35 alpha:1.0];
    KlausPillButton *cAllow = [self.confirmContainer viewWithTag:601];
    if ([cAllow isKindOfClass:KlausPillButton.class]) [cAllow applyThemeDark:dark];
    KlausPillButton *cDeny = [self.confirmContainer viewWithTag:602];
    if ([cDeny isKindOfClass:KlausPillButton.class]) [cDeny applyThemeDark:dark];

    self.confirmRequestId = [args[@"requestId"] isKindOfClass:NSString.class] ? args[@"requestId"] : @"";
    NSString *label = [args[@"label"] isKindOfClass:NSString.class] ? args[@"label"] : @"Confirm Action";
    self.confirmTitle.stringValue = label;
    double timeoutMs = [args[@"timeoutMs"] isKindOfClass:NSNumber.class] ? [args[@"timeoutMs"] doubleValue] : 3000.0;
    BOOL autoCountdown = [args[@"autoCountdown"] isKindOfClass:NSNumber.class] ? [args[@"autoCountdown"] boolValue] : NO;
    self.confirmDurationSec = fmax(0.5, timeoutMs / 1000.0);
    self.confirmDeadline = autoCountdown ? (CFAbsoluteTimeGetCurrent() + self.confirmDurationSec) : 0;
    double initialProgress = [args[@"progress"] isKindOfClass:NSNumber.class] ? [args[@"progress"] doubleValue] : 0.72;
    KlausUpdateConfirmRingLayer(self.confirmRingLayer, (CGFloat)fmin(1.0, fmax(0.05, autoCountdown ? 1.0 : initialProgress)), dark);
    self.confirmTimerLabel.stringValue = [NSString stringWithFormat:@"%.1fs · Tab", self.confirmDurationSec];

    CGFloat w = 412.0, h = 48.0;
    CGFloat x = [args[@"x"] isKindOfClass:NSNumber.class] ? [args[@"x"] doubleValue] : 560.0;
    CGFloat y = [args[@"y"] isKindOfClass:NSNumber.class] ? [args[@"y"] doubleValue] : 380.0;
    NSRect frame = ScreenRectFromTopLeft(NSMakeRect(x, y, w, h), nil);
    [self.confirmPanel setFrame:frame display:NO];
    [self.confirmPanel orderFrontRegardless];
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
        @"windowNumber": @(self.confirmPanel.windowNumber),
        @"sharingNone": (self.confirmPanel.sharingType == NSWindowSharingNone) ? @YES : @NO,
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
    [self.permPanel orderOut:nil];
    self.permActive = NO;
    EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"permissionGuide", @"action": @"restart"});
}

- (void)onPermDismissClicked:(id)sender {
    (void)sender;
    [self.permPanel orderOut:nil];
    self.permActive = NO;
    EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"permissionGuide", @"action": @"dismiss"});
}

- (NSDictionary *)handlePermissionGuide:(NSDictionary *)args {
    BOOL visible = args[@"visible"] ? [args[@"visible"] boolValue] : YES;
    if (!visible) {
        [self.permPanel orderOut:nil];
        self.permActive = NO;
        return @{@"ok": @YES, @"visible": @NO};
    }
    NSString *theme = [args[@"theme"] isKindOfClass:NSString.class] ? args[@"theme"] : self.themePref;
    BOOL dark = IsDarkThemeForPreference(theme);
    BOOL reduced = EffectiveReducedMotion(args[@"reducedMotion"]);
    BOOL captureVisible = [args[@"captureVisible"] boolValue];
    BOOL zh = [args[@"language"] isKindOfClass:NSString.class] && [args[@"language"] isEqualToString:@"zh"];
    NSString *kind = [args[@"focusedKind"] isKindOfClass:NSString.class] ? args[@"focusedKind"] : @"accessibility";
    self.permFocusedKind = kind;

    // Permission onboarding is mutually exclusive with active screen-control Metal surfaces;
    // release unused Metal drawables before showing the permission guide.
    if (self.receiptPanel) {
        [self.receiptView releaseDrawableBacking];
        [self.receiptPanel close];
        self.receiptPanel = nil;
        self.receiptView = nil;
        self.receiptActive = NO;
    }
    if (self.pointerPanel) {
        [self.pointerView releaseDrawableBacking];
        [self.pointerPanel close];
        self.pointerPanel = nil;
        self.pointerView = nil;
        self.pointerActive = NO;
    }
    if (self.guidePanel) {
        [self.guideInkView releaseDrawableBacking];
        [self.guidePanel orderOut:nil];
        [self.guidePanel close];
        self.guidePanel = nil;
        self.guideInkView = nil;
        self.guideActive = NO;
    }

    if (!self.permPanel) {
        NSPanel *p = [[NSPanel alloc] initWithContentRect:NSMakeRect(0, 0, 382, 266)
            styleMask:(NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel)
            backing:NSBackingStoreBuffered defer:NO];
        ConfigureNonActivatingPanel(p, NO, captureVisible);
        NSView *box = [[NSView alloc] initWithFrame:p.contentView.bounds];
        box.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        box.wantsLayer = YES;
        box.layer.cornerRadius = 18.0;
        box.layer.masksToBounds = YES;
        box.layer.borderWidth = 1.0;
        p.contentView = box;

        KlausTextView *t = [KlausTextView labelWithString:@""];
        t.font = KlausTitleFont();
        t.frame = NSMakeRect(18, 226, 346, 22);
        [box addSubview:t];

        KlausTextView *sub = [KlausTextView labelWithString:@""];
        sub.wrapped = YES;
        sub.font = KlausBodyFont();
        sub.frame = NSMakeRect(18, 180, 346, 40);
        [box addSubview:sub];

        KlausDraggableAppView *drag = [[KlausDraggableAppView alloc] initWithFrame:NSMakeRect(18, 118, 346, 52)];
        drag.wantsLayer = YES;
        drag.layer.cornerRadius = 12.0;
        drag.layer.borderWidth = 1.0;
        KlausSymbolBadgeView *iconView = [[KlausSymbolBadgeView alloc] initWithFrame:NSMakeRect(10, 8, 36, 36)];
        iconView.symbolName = @"app.badge.checkmark";
        iconView.tintColor = [NSColor colorWithRed:0.12 green:0.50 blue:0.96 alpha:1.0];
        [drag addSubview:iconView];
        KlausTextView *dragLbl = [KlausTextView labelWithString:@"Drag Klaus.app into System Settings"];
        dragLbl.tag = 701;
        dragLbl.font = KlausTitleFont();
        dragLbl.frame = NSMakeRect(54, 16, 280, 18);
        [drag addSubview:dragLbl];
        [box addSubview:drag];

        KlausTextView *st = [KlausTextView labelWithString:@""];
        st.wrapped = YES;
        st.font = KlausBodyFont();
        st.frame = NSMakeRect(18, 62, 346, 44);
        [box addSubview:st];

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

        self.permPanel = p;
        self.permContainer = box;
        self.permTitle = t;
        self.permSubtitle = sub;
        self.permStatusLabel = st;
        self.permDragView = drag;
    } else {
        self.permPanel.sharingType = captureVisible ? NSWindowSharingReadOnly : NSWindowSharingNone;
    }

    // Theme colors are applied explicitly via CALayer/textColor properties.
    self.permContainer.layer.backgroundColor = (dark
        ? [NSColor colorWithRed:0.10 green:0.12 blue:0.16 alpha:0.94]
        : [NSColor colorWithRed:0.97 green:0.98 blue:1.0 alpha:0.96]).CGColor;
    self.permContainer.layer.borderColor = (dark
        ? [NSColor colorWithWhite:1.0 alpha:0.18]
        : [NSColor colorWithRed:0.16 green:0.24 blue:0.36 alpha:0.16]).CGColor;
    self.permDragView.darkTheme = dark;
    self.permDragView.appBundlePath = [args[@"appBundlePath"] isKindOfClass:NSString.class] ? args[@"appBundlePath"] : @"/Applications/Klaus.app";
    self.permDragView.layer.backgroundColor = (dark ? [NSColor colorWithWhite:1.0 alpha:0.08] : [NSColor colorWithWhite:0.0 alpha:0.05]).CGColor;
    self.permDragView.layer.borderColor = (dark ? [NSColor colorWithWhite:1.0 alpha:0.18] : [NSColor colorWithWhite:0.0 alpha:0.12]).CGColor;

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

    self.permTitle.stringValue = zh ? @"开启屏幕协作系统权限" : @"Enable Screen Companion Permissions";
    self.permSubtitle.stringValue = zh
        ? @"将下方 Klaus.app 图标拖入系统设置列表，或点击按钮直达对应权限面板。"
        : @"Drag the Klaus.app icon below into System Settings, or jump directly to the permission pane.";
    KlausTextView *dragLbl = [self.permDragView viewWithTag:701];
    if (dragLbl) {
        dragLbl.stringValue = zh ? @"按住拖拽 Klaus.app 到系统设置列表" : @"Drag Klaus.app into System Settings";
        dragLbl.textColor = dark ? [NSColor colorWithWhite:0.95 alpha:1.0] : [NSColor colorWithWhite:0.14 alpha:1.0];
    }
    NSString *(^fmtState)(BOOL, NSString *) = ^NSString *(BOOL granted, NSString *raw) {
        if (granted) return zh ? @"已开启" : @"Ready";
        if ([raw isEqualToString:@"unknown"]) return zh ? @"待确认" : @"Unknown";
        return zh ? @"待开启" : @"Pending";
    };
    self.permStatusLabel.stringValue = zh
        ? [NSString stringWithFormat:@"辅助功能: %@   ·   屏幕录制: %@\n麦克风: %@", fmtState(axOk, axStatus), fmtState(srOk, srStatus), fmtState(micOk, micStatus)]
        : [NSString stringWithFormat:@"Accessibility: %@  ·  Screen Recording: %@\nMicrophone: %@", fmtState(axOk, axStatus), fmtState(srOk, srStatus), fmtState(micOk, micStatus)];
    self.permTitle.textColor = dark ? [NSColor colorWithWhite:0.96 alpha:1.0] : [NSColor colorWithWhite:0.10 alpha:1.0];
    self.permSubtitle.textColor = dark ? [NSColor colorWithWhite:0.78 alpha:1.0] : [NSColor colorWithWhite:0.28 alpha:1.0];
    self.permStatusLabel.textColor = dark ? [NSColor colorWithRed:0.45 green:0.82 blue:1.0 alpha:1.0] : [NSColor colorWithRed:0.08 green:0.42 blue:0.86 alpha:1.0];
    KlausPillButton *openBtn = [self.permContainer viewWithTag:702];
    if ([openBtn isKindOfClass:KlausPillButton.class]) { [openBtn setTitle:zh ? @"打开系统设置" : @"Open Settings"]; [openBtn applyThemeDark:dark]; }
    KlausPillButton *restartBtn = [self.permContainer viewWithTag:704];
    if ([restartBtn isKindOfClass:KlausPillButton.class]) { [restartBtn setTitle:zh ? @"重启生效" : @"Restart App"]; [restartBtn applyThemeDark:dark]; }
    KlausPillButton *closeBtn = [self.permContainer viewWithTag:703];
    if ([closeBtn isKindOfClass:KlausPillButton.class]) { [closeBtn setTitle:zh ? @"关闭" : @"Close"]; [closeBtn applyThemeDark:dark]; }

    NSScreen *scr = PrimaryGlobalScreen();
    NSRect wa = scr ? scr.visibleFrame : NSMakeRect(0, 0, 1440, 900);
    CGFloat w = 382.0, h = 266.0;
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

    if (!reduced && self.permActive) {
        [NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
            ctx.duration = 0.25;
            ctx.timingFunction = [CAMediaTimingFunction functionWithControlPoints:0.22f :1.0f :0.36f :1.0f];
            [[self.permPanel animator] setFrame:NSMakeRect(x, y, w, h) display:YES];
        } completionHandler:nil];
    } else {
        [self.permPanel setFrame:NSMakeRect(x, y, w, h) display:YES];
    }

    [self.permPanel orderFrontRegardless];
    self.permActive = YES;

    return @{
        @"ok": @YES,
        @"visible": @YES,
        @"windowNumber": @(self.permPanel.windowNumber),
        @"sharingNone": (self.permPanel.sharingType == NSWindowSharingNone) ? @YES : @NO,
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
    if ([surface isEqualToString:@"companionIsland"]) { targetView = self.islandPanel.contentView; metalSubView = self.islandHaloView; }
    else if ([surface isEqualToString:@"receiptCard"]) { targetView = self.receiptPanel.contentView; metalSubView = self.receiptView; }
    else if ([surface isEqualToString:@"pointer"]) { targetView = self.pointerPanel.contentView; metalSubView = self.pointerView; }
    else if ([surface isEqualToString:@"guide"]) { targetView = self.guidePanel.contentView; metalSubView = self.guideInkView; }
    else if ([surface isEqualToString:@"confirmPill"]) { targetView = self.confirmPanel.contentView; }
    else if ([surface isEqualToString:@"permissionGuide"]) { targetView = self.permPanel.contentView; }

    if (!targetView) return @{@"ok": @NO, @"error": @"Target overlay surface is not active"};
    [CATransaction flush];

    NSData *png = nil;
    if ([surface isEqualToString:@"pointer"]) {
        png = [metalSubView renderSnapshotPngData];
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
                NSBitmapImageRep *subRep = [sub bitmapImageRepForCachingDisplayInRect:sub.bounds];
                if (subRep) {
                    [sub cacheDisplayInRect:sub.bounds toBitmapImageRep:subRep];
                    [subRep drawInRect:sf fromRect:NSZeroRect operation:NSCompositingOperationSourceOver fraction:1.0 respectFlipped:NO hints:nil];
                }
            }
        } else {
            NSBitmapImageRep *uiRep = [targetView bitmapImageRepForCachingDisplayInRect:b];
            if (uiRep) {
                [targetView cacheDisplayInRect:b toBitmapImageRep:uiRep];
                [uiRep drawInRect:b fromRect:NSZeroRect operation:NSCompositingOperationSourceOver fraction:1.0 respectFlipped:NO hints:nil];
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
        && (!self.receiptPanel || self.receiptPanel.sharingType == NSWindowSharingNone)
        && (!self.pointerPanel || self.pointerPanel.sharingType == NSWindowSharingNone)
        && (!self.guidePanel || self.guidePanel.sharingType == NSWindowSharingNone)
        && (!self.confirmPanel || self.confirmPanel.sharingType == NSWindowSharingNone)
        && (!self.permPanel || self.permPanel.sharingType == NSWindowSharingNone);
    return @{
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
        @"surfaces": @{
            @"companionIsland": self.islandActive ? @YES : @NO,
            @"receiptCard": self.receiptActive ? @YES : @NO,
            @"pointer": self.pointerActive ? @YES : @NO,
            @"guide": self.guideActive ? @YES : @NO,
            @"confirmPill": self.confirmActive ? @YES : @NO,
            @"permissionGuide": self.permActive ? @YES : @NO,
        },
        @"sharingNoneEnforced": sharingNoneEnforced ? @YES : @NO,
    };
}

- (void)closeAll {
    @autoreleasepool {
        self.receiptDismissGen += 1;
        [self.islandHaloView releaseDrawableBacking];
        [self.islandPanel orderOut:nil];
        [self.islandPanel close];
        self.islandPanel = nil;
        self.islandHaloView = nil;
        self.islandActive = NO;
        self.islandAnimating = NO;
        [self.receiptView releaseDrawableBacking];
        [self.receiptPanel orderOut:nil];
        [self.receiptPanel close];
        self.receiptPanel = nil;
        self.receiptView = nil;
        self.receiptActive = NO;
        [self.pointerView releaseDrawableBacking];
        [self.pointerPanel orderOut:nil];
        [self.pointerPanel close];
        self.pointerPanel = nil;
        self.pointerView = nil;
        self.pointerActive = NO;
        [self.guideInkView releaseDrawableBacking];
        for (NSView *v in self.guidePlatterViews) [v removeFromSuperview];
        [self.guidePlatterViews removeAllObjects];
        [self.guidePanel orderOut:nil];
        [self.guidePanel close];
        self.guidePanel = nil;
        self.guideInkView = nil;
        self.guideActive = NO;
        [self hideConfirmPill];
        if (self.confirmKeyMonitor) {
            [NSEvent removeMonitor:self.confirmKeyMonitor];
            self.confirmKeyMonitor = nil;
        }
        [self.confirmPanel close];
        self.confirmPanel = nil;
        self.confirmRingLayer = nil;
        [self.permPanel orderOut:nil];
        [self.permPanel close];
        self.permPanel = nil;
        self.permActive = NO;
        [self updateDisplayLinkState];
        if (_frameTimer) {
            dispatch_source_cancel(_frameTimer);
            _frameTimer = nil;
            self.displayLinkRunning = NO;
        }
        [CATransaction flush];
    }
    malloc_zone_pressure_relief(NULL, 0);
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

void KlausOverlayShutdown(void) {
    if ([NSThread isMainThread]) {
        [[KlausOverlayManager shared] closeAll];
    } else {
        dispatch_sync(dispatch_get_main_queue(), ^{
            [[KlausOverlayManager shared] closeAll];
        });
    }
}
