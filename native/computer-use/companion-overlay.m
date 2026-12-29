#import "companion-overlay.h"

#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreVideo/CoreVideo.h>
#import <Metal/Metal.h>
#import <QuartzCore/QuartzCore.h>
#import <mach/mach.h>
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
    NSAppearance *app = [NSApp effectiveAppearance];
    NSAppearanceName best = [app bestMatchFromAppearancesWithNames:@[NSAppearanceNameAqua, NSAppearanceNameDarkAqua]];
    return [best isEqualToString:NSAppearanceNameDarkAqua];
}

static BOOL EffectiveReducedMotion(id overrideVal) {
    if ([overrideVal isKindOfClass:NSNumber.class]) {
        return [overrideVal boolValue];
    }
    return NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceMotion;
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

static NSString *LoadEmbeddedMetalSource(void) {
    unsigned long size = 0;
    const uint8_t *bytes = getsectiondata(&_mh_execute_header, "__TEXT", "__companion_msl", &size);
    if (!bytes || size == 0) return nil;
    return [[NSString alloc] initWithBytes:bytes length:(NSUInteger)size encoding:NSUTF8StringEncoding];
}

static void ConfigureNonActivatingPanel(NSPanel *panel, BOOL clickThrough, BOOL captureVisible) {
    panel.opaque = NO;
    panel.backgroundColor = [NSColor clearColor];
    panel.hasShadow = !clickThrough;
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

static CGRect ScreenRectFromTopLeft(CGRect topLeftRect, NSScreen *screen) {
    NSScreen *ref = screen ?: NSScreen.mainScreen ?: NSScreen.screens.firstObject;
    CGFloat maxY = ref ? NSMaxY(ref.frame) : 900.0;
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
    NSString *msl = LoadEmbeddedMetalSource();
    if (!msl.length) {
        self.compileError = @"Embedded companion-shaders.metal section missing";
        return self;
    }
    NSError *err = nil;
    MTLCompileOptions *opts = [[MTLCompileOptions alloc] init];
    self.library = [self.device newLibraryWithSource:msl options:opts error:&err];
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
- (nullable NSData *)renderSnapshotPngData;
@end

@implementation KlausMetalView
- (instancetype)initWithFrame:(NSRect)frameRect {
    self = [super initWithFrame:frameRect];
    if (!self) return nil;
    self.maxRenderScale = 2.0;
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

- (void)drawNow {
    @autoreleasepool {
        KlausMetalRegistry *reg = [KlausMetalRegistry shared];
        if (!reg.ready || !self.metalLayer.device) return;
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
@end

@implementation KlausReceiptView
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

// ---------------------------------------------------------------------------
// Unified Native AppKit + Metal Overlay Manager (demand-driven CVDisplayLink)
// ---------------------------------------------------------------------------

@interface KlausOverlayManager : NSObject {
    CVDisplayLinkRef _displayLink;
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
@property(nonatomic, strong, nullable) NSVisualEffectView *islandEffect;
@property(nonatomic, strong, nullable) KlausHaloView *islandHaloView;
@property(nonatomic, strong, nullable) NSTextField *islandLabel;
@property(nonatomic, strong, nullable) NSButton *islandPauseBtn;
@property(nonatomic, strong, nullable) NSButton *islandStopBtn;
@property(nonatomic, assign) BOOL islandActive;
@property(nonatomic, assign) BOOL islandAnimating;
@property(nonatomic, copy) NSString *islandPhase;

@property(nonatomic, strong, nullable) NSPanel *receiptPanel;
@property(nonatomic, strong, nullable) KlausReceiptView *receiptView;
@property(nonatomic, strong, nullable) NSTextField *receiptTitle;
@property(nonatomic, strong, nullable) NSTextField *receiptBody;
@property(nonatomic, assign) BOOL receiptActive;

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
@property(nonatomic, strong, nullable) NSVisualEffectView *confirmEffect;
@property(nonatomic, strong, nullable) NSTextField *confirmTitle;
@property(nonatomic, strong, nullable) NSTextField *confirmTimerLabel;
@property(nonatomic, copy, nullable) NSString *confirmRequestId;
@property(nonatomic, assign) CFTimeInterval confirmDeadline;
@property(nonatomic, assign) double confirmDurationSec;
@property(nonatomic, assign) BOOL confirmActive;
@property(nonatomic, strong, nullable) id confirmKeyMonitor;

// Surface 5: Permission Guide
@property(nonatomic, strong, nullable) NSPanel *permPanel;
@property(nonatomic, strong, nullable) NSVisualEffectView *permEffect;
@property(nonatomic, strong, nullable) NSTextField *permTitle;
@property(nonatomic, strong, nullable) NSTextField *permSubtitle;
@property(nonatomic, strong, nullable) NSTextField *permStatusLabel;
@property(nonatomic, strong, nullable) KlausDraggableAppView *permDragView;
@property(nonatomic, copy, nullable) NSString *permFocusedKind;
@property(nonatomic, assign) BOOL permActive;

+ (instancetype)shared;
- (void)tickOnMainThread;
@end

static _Atomic BOOL gDisplayLinkTickPending = NO;

static CVReturn KlausOverlayDisplayLinkCallback(
    CVDisplayLinkRef displayLink,
    const CVTimeStamp *now,
    const CVTimeStamp *outputTime,
    CVOptionFlags flagsIn,
    CVOptionFlags *flagsOut,
    void *ctx
) {
    (void)displayLink; (void)now; (void)outputTime; (void)flagsIn; (void)flagsOut;
    if (atomic_exchange(&gDisplayLinkTickPending, YES)) {
        return kCVReturnSuccess;
    }
    KlausOverlayManager *mgr = (__bridge KlausOverlayManager *)ctx;
    dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            atomic_store(&gDisplayLinkTickPending, NO);
            [mgr tickOnMainThread];
        }
    });
    return kCVReturnSuccess;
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
        if (!_displayLink) {
            CVDisplayLinkCreateWithActiveCGDisplays(&_displayLink);
            if (_displayLink) {
                CVDisplayLinkSetOutputCallback(_displayLink, KlausOverlayDisplayLinkCallback, (__bridge void *)self);
            }
        }
        if (_displayLink) {
            self.lastTickTime = CFAbsoluteTimeGetCurrent();
            self.fpsWindowStart = self.lastTickTime;
            self.fpsWindowFrames = 0;
            CVDisplayLinkStart(_displayLink);
            self.displayLinkRunning = YES;
        }
    } else if (!needed && self.displayLinkRunning) {
        if (_displayLink) CVDisplayLinkStop(_displayLink);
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
        NSScreen *scr = NSScreen.mainScreen ?: NSScreen.screens.firstObject;
        CGFloat panelSize = 240.0;
        NSRect pRect = ScreenRectFromTopLeft(
            NSMakeRect(self.pointerView.currentPos.x - panelSize * 0.5,
                       self.pointerView.currentPos.y - panelSize * 0.5,
                       panelSize, panelSize),
            scr);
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
        NSVisualEffectView *vev = [[NSVisualEffectView alloc] initWithFrame:p.contentView.bounds];
        vev.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        vev.blendingMode = NSVisualEffectBlendingModeBehindWindow;
        vev.state = NSVisualEffectStateActive;
        vev.wantsLayer = YES;
        vev.layer.cornerRadius = 26.0;
        vev.layer.masksToBounds = YES;
        p.contentView = vev;

        KlausHaloView *halo = [[KlausHaloView alloc] initWithFrame:vev.bounds];
        halo.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        [vev addSubview:halo];

        NSTextField *lbl = [NSTextField labelWithString:@"Screen Companion"];
        lbl.font = [NSFont systemFontOfSize:13 weight:NSFontWeightSemibold];
        lbl.lineBreakMode = NSLineBreakByTruncatingTail;
        lbl.frame = NSMakeRect(148, 18, 174, 20);
        [vev addSubview:lbl];

        NSButton *pauseBtn = [NSButton buttonWithTitle:@"Pause" target:self action:@selector(onIslandPauseClicked:)];
        pauseBtn.bezelStyle = NSBezelStyleRounded;
        pauseBtn.controlSize = NSControlSizeSmall;
        pauseBtn.frame = NSMakeRect(326, 14, 52, 28);
        [vev addSubview:pauseBtn];

        NSButton *stopBtn = [NSButton buttonWithTitle:@"Stop" target:self action:@selector(onIslandStopClicked:)];
        stopBtn.bezelStyle = NSBezelStyleRounded;
        stopBtn.controlSize = NSControlSizeSmall;
        stopBtn.frame = NSMakeRect(382, 14, 48, 28);
        [vev addSubview:stopBtn];

        self.islandPanel = p;
        self.islandEffect = vev;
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

    [self ensureIslandPanelWithCaptureVisible:captureVisible];

    NSString *form = [args[@"form"] isKindOfClass:NSString.class] ? args[@"form"] : @"collapsed";
    CGFloat w = [form isEqualToString:@"orb"] ? 68.0 : ([form isEqualToString:@"expanded"] ? 540.0 : 488.0);
    CGFloat h = [form isEqualToString:@"orb"] ? 68.0 : ([form isEqualToString:@"expanded"] ? 92.0 : 56.0);
    NSScreen *scr = NSScreen.mainScreen ?: NSScreen.screens.firstObject;
    NSRect wa = scr ? scr.visibleFrame : NSMakeRect(0, 0, 1440, 900);
    CGFloat x = NSMinX(wa) + (NSWidth(wa) - w) * 0.5;
    CGFloat y = NSMaxY(wa) - h - 12.0;
    if ([args[@"x"] isKindOfClass:NSNumber.class] && [args[@"y"] isKindOfClass:NSNumber.class]) {
        NSRect converted = ScreenRectFromTopLeft(NSMakeRect([args[@"x"] doubleValue], [args[@"y"] doubleValue], w, h), scr);
        x = converted.origin.x;
        y = converted.origin.y;
    }

    self.islandPanel.appearance = [NSAppearance appearanceNamed:(dark ? NSAppearanceNameDarkAqua : NSAppearanceNameAqua)];
    self.islandEffect.material = dark ? NSVisualEffectMaterialHUDWindow : NSVisualEffectMaterialPopover;
    self.islandEffect.layer.cornerRadius = [form isEqualToString:@"orb"] ? 34.0 : 26.0;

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

    self.islandHaloView.frame = self.islandEffect.bounds;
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
    self.islandPauseBtn.title = [phase isEqualToString:@"paused"]
        ? (hasCjk ? @"继续" : @"Resume")
        : (hasCjk ? @"暂停" : @"Pause");
    self.islandStopBtn.title = hasCjk ? @"停止" : @"Stop";
    self.islandPauseBtn.frame = NSMakeRect(w - 118.0, (h - 28.0) * 0.5, 56.0, 28.0);
    self.islandStopBtn.frame = NSMakeRect(w - 58.0, (h - 28.0) * 0.5, 48.0, 28.0);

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

- (NSDictionary *)handleReceiptCard:(NSDictionary *)args {
    BOOL visible = args[@"visible"] ? [args[@"visible"] boolValue] : YES;
    if (!visible) {
        [self.receiptPanel orderOut:nil];
        self.receiptActive = NO;
        [self updateDisplayLinkState];
        return @{@"ok": @YES, @"visible": @NO};
    }
    NSString *theme = [args[@"theme"] isKindOfClass:NSString.class] ? args[@"theme"] : self.themePref;
    BOOL dark = IsDarkThemeForPreference(theme);
    BOOL reduced = EffectiveReducedMotion(args[@"reducedMotion"]);
    BOOL captureVisible = [args[@"captureVisible"] boolValue];

    if (!self.receiptPanel) {
        NSPanel *p = [[NSPanel alloc] initWithContentRect:NSMakeRect(0, 0, 380, 124)
            styleMask:(NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel)
            backing:NSBackingStoreBuffered defer:NO];
        ConfigureNonActivatingPanel(p, NO, captureVisible);
        KlausReceiptView *rv = [[KlausReceiptView alloc] initWithFrame:p.contentView.bounds];
        rv.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        p.contentView = rv;

        NSTextField *t = [NSTextField labelWithString:@"Task Completed"];
        t.font = [NSFont systemFontOfSize:13 weight:NSFontWeightBold];
        t.frame = NSMakeRect(22, 82, 336, 20);
        [rv addSubview:t];

        NSTextField *b = [NSTextField wrappingLabelWithString:@""];
        b.font = [NSFont systemFontOfSize:12 weight:NSFontWeightRegular];
        b.frame = NSMakeRect(22, 22, 336, 54);
        [rv addSubview:b];

        self.receiptPanel = p;
        self.receiptView = rv;
        self.receiptTitle = t;
        self.receiptBody = b;
    } else {
        self.receiptPanel.sharingType = captureVisible ? NSWindowSharingReadOnly : NSWindowSharingNone;
    }

    NSScreen *scr = NSScreen.mainScreen ?: NSScreen.screens.firstObject;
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

    return @{
        @"ok": @YES,
        @"visible": @YES,
        @"windowNumber": @(self.receiptPanel.windowNumber),
        @"sharingNone": (self.receiptPanel.sharingType == NSWindowSharingNone) ? @YES : @NO,
    };
}

// --- Surface 2: Pointer Overlay ---

- (NSDictionary *)handlePointer:(NSDictionary *)args {
    BOOL visible = args[@"visible"] ? [args[@"visible"] boolValue] : YES;
    if (!visible) {
        [self.pointerPanel orderOut:nil];
        self.pointerActive = NO;
        self.pointerView.animating = NO;
        [self updateDisplayLinkState];
        return @{@"ok": @YES, @"visible": @NO};
    }
    NSString *theme = [args[@"theme"] isKindOfClass:NSString.class] ? args[@"theme"] : self.themePref;
    BOOL dark = IsDarkThemeForPreference(theme);
    BOOL reduced = EffectiveReducedMotion(args[@"reducedMotion"]);
    BOOL captureVisible = [args[@"captureVisible"] boolValue];

    NSScreen *scr = NSScreen.mainScreen ?: NSScreen.screens.firstObject;
    NSRect fullFrame = scr ? scr.frame : NSMakeRect(0, 0, 1440, 900);
    float tx = [args[@"x"] isKindOfClass:NSNumber.class] ? [args[@"x"] floatValue] : (float)(fullFrame.size.width * 0.5);
    float ty = [args[@"y"] isKindOfClass:NSNumber.class] ? [args[@"y"] floatValue] : (float)(fullFrame.size.height * 0.5);
    CGFloat panelSize = 240.0;
    NSRect pFrame = ScreenRectFromTopLeft(NSMakeRect(tx - panelSize * 0.5, ty - panelSize * 0.5, panelSize, panelSize), scr);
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
    NSString *speedName = [args[@"pointerSpeed"] isKindOfClass:NSString.class] ? args[@"pointerSpeed"] : @"balanced";
    float speed = 5200.0f;
    if ([speedName isEqualToString:@"fast"]) speed = 100000.0f;
    else if ([speedName isEqualToString:@"deliberate"] || [speedName isEqualToString:@"slow"]) speed = 2600.0f;

    NSString *style = [args[@"style"] isKindOfClass:NSString.class] ? args[@"style"] : @"companion";
    int styleCode = 0;
    if ([style isEqualToString:@"ring"] || [style isEqualToString:@"pulse"]) styleCode = 1;
    else if ([style isEqualToString:@"arrow"] || [style isEqualToString:@"classic"]) styleCode = 2;
    else if ([style isEqualToString:@"spark"] || [style isEqualToString:@"orb"]) styleCode = 3;
    else if ([style isEqualToString:@"crosshair"] || [style isEqualToString:@"reticle"]) styleCode = 4;

    NSString *phase = [args[@"phase"] isKindOfClass:NSString.class] ? args[@"phase"] : @"moving";
    int phaseCode = 1;
    if ([phase isEqualToString:@"idle"]) phaseCode = 0;
    else if ([phase isEqualToString:@"clicking"]) phaseCode = 2;
    else if ([phase isEqualToString:@"dragging"]) phaseCode = 3;

    self.pointerView.darkTheme = dark;
    self.pointerView.reducedMotion = reduced;
    self.pointerView.styleCode = styleCode;
    self.pointerView.phaseCode = phaseCode;
    self.pointerView.speedPtsPerSec = speed;

    if ([args[@"fromX"] isKindOfClass:NSNumber.class] && [args[@"fromY"] isKindOfClass:NSNumber.class]) {
        self.pointerView.currentPos = simd_make_float2([args[@"fromX"] floatValue], [args[@"fromY"] floatValue]);
    } else if (!self.pointerActive) {
        self.pointerView.currentPos = simd_make_float2(tx, ty);
    }
    self.pointerView.targetPos = simd_make_float2(tx, ty);
    if ([args[@"velocityX"] isKindOfClass:NSNumber.class] && [args[@"velocityY"] isKindOfClass:NSNumber.class]) {
        self.pointerView.velocity = simd_make_float2([args[@"velocityX"] floatValue], [args[@"velocityY"] floatValue]);
    }
    if ([args[@"ripple"] boolValue] || phaseCode == 2) {
        self.pointerView.rippleProgress = 0.08f;
    }

    BOOL shouldAnimate = (!reduced && speed < 50000.0f && simd_length(self.pointerView.targetPos - self.pointerView.currentPos) > 0.75f)
        || (self.pointerView.rippleProgress > 0.0f && !reduced);
    if (!shouldAnimate) {
        self.pointerView.currentPos = self.pointerView.targetPos;
        if (![args[@"velocityX"] isKindOfClass:NSNumber.class]) {
            self.pointerView.velocity = simd_make_float2(0.0f, 0.0f);
        }
    }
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
        [self.guidePanel orderOut:nil];
        [self.guidePanel close];
        self.guidePanel = nil;
        self.guideInkView = nil;
        self.guideActive = NO;
        [self updateDisplayLinkState];
        return @{@"ok": @YES, @"visible": @NO, @"segmentCount": @0};
    }

    NSString *theme = [args[@"theme"] isKindOfClass:NSString.class] ? args[@"theme"] : self.themePref;
    BOOL dark = IsDarkThemeForPreference(theme);
    BOOL reduced = EffectiveReducedMotion(args[@"reducedMotion"]);
    BOOL captureVisible = [args[@"captureVisible"] boolValue];

    NSScreen *scr = NSScreen.mainScreen ?: NSScreen.screens.firstObject;
    NSRect fullFrame = scr ? scr.frame : NSMakeRect(0, 0, 1440, 900);
    if (!self.guidePanel) {
        NSPanel *p = [[NSPanel alloc] initWithContentRect:fullFrame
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
        [self.guidePanel setFrame:fullFrame display:NO];
    }

    for (NSView *v in self.guidePlatterViews) [v removeFromSuperview];
    [self.guidePlatterViews removeAllObjects];

    NSMutableData *segData = [NSMutableData data];
    NSUInteger segCount = 0;
    NSArray *items = [args[@"items"] isKindOfClass:NSArray.class] ? args[@"items"] : @[];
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
                [segData appendBytes:&seg length:sizeof(seg)];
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
                [segData appendBytes:&wing1 length:sizeof(wing1)];
                [segData appendBytes:&wing2 length:sizeof(wing2)];
                segCount += 2;
            }
        } else if ([kind isEqualToString:@"ring"] && segCount < 256) {
            KlausInkSegmentGPU seg;
            seg.p0 = simd_make_float2([item[@"x"] floatValue], [item[@"y"] floatValue]);
            seg.p1 = simd_make_float2([item[@"radius"] isKindOfClass:NSNumber.class] ? [item[@"radius"] floatValue] : 28.0f, 0.0f);
            seg.color = col;
            seg.width = width;
            seg.opacity = opacity;
            seg.kind = 1.0f;
            seg.fade = fade;
            [segData appendBytes:&seg length:sizeof(seg)];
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
            [segData appendBytes:&seg length:sizeof(seg)];
            segCount++;
        }

        // Optional frosted glass annotation platter with SF Symbol icon
        NSString *label = [item[@"label"] isKindOfClass:NSString.class] ? item[@"label"] : nil;
        if (label.length) {
            CGFloat lx = [item[@"labelX"] isKindOfClass:NSNumber.class] ? [item[@"labelX"] doubleValue] : [item[@"x"] doubleValue];
            CGFloat ly = [item[@"labelY"] isKindOfClass:NSNumber.class] ? [item[@"labelY"] doubleValue] : [item[@"y"] doubleValue];
            CGFloat pw = MIN(260.0, MAX(120.0, label.length * 9.0 + 48.0));
            CGFloat ph = 32.0;
            NSRect platterRect = NSMakeRect(lx, fullFrame.size.height - ly - ph, pw, ph);
            NSVisualEffectView *platter = [[NSVisualEffectView alloc] initWithFrame:platterRect];
            platter.blendingMode = NSVisualEffectBlendingModeBehindWindow;
            platter.material = dark ? NSVisualEffectMaterialHUDWindow : NSVisualEffectMaterialPopover;
            platter.state = NSVisualEffectStateActive;
            platter.appearance = [NSAppearance appearanceNamed:(dark ? NSAppearanceNameDarkAqua : NSAppearanceNameAqua)];
            platter.wantsLayer = YES;
            platter.layer.cornerRadius = 14.0;
            platter.layer.masksToBounds = YES;

            NSString *symName = [item[@"symbol"] isKindOfClass:NSString.class] ? item[@"symbol"] : @"hand.tap.fill";
            NSImage *symImg = [NSImage imageWithSystemSymbolName:symName accessibilityDescription:nil];
            if (symImg) {
                NSImageView *iv = [[NSImageView alloc] initWithFrame:NSMakeRect(10, 7, 18, 18)];
                iv.image = symImg;
                iv.contentTintColor = [NSColor systemBlueColor];
                [platter addSubview:iv];
            }
            NSTextField *tf = [NSTextField labelWithString:label];
            tf.font = [NSFont systemFontOfSize:12 weight:NSFontWeightSemibold];
            tf.textColor = dark ? [NSColor colorWithWhite:0.96 alpha:1.0] : [NSColor colorWithWhite:0.12 alpha:1.0];
            tf.frame = NSMakeRect(32, 7, pw - 40.0, 18);
            [platter addSubview:tf];

            [self.guideInkView addSubview:platter];
            [self.guidePlatterViews addObject:platter];
        }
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
    if (self.confirmKeyMonitor) {
        [NSEvent removeMonitor:self.confirmKeyMonitor];
        self.confirmKeyMonitor = nil;
    }
    [self.confirmPanel orderOut:nil];
    self.confirmActive = NO;
    self.confirmDeadline = 0;
    self.confirmRequestId = nil;
    [self updateDisplayLinkState];
}

- (NSDictionary *)handleConfirmPill:(NSDictionary *)args {
    BOOL visible = args[@"visible"] ? [args[@"visible"] boolValue] : YES;
    if (!visible) {
        [self hideConfirmPill];
        return @{@"ok": @YES, @"visible": @NO};
    }
    NSString *theme = [args[@"theme"] isKindOfClass:NSString.class] ? args[@"theme"] : self.themePref;
    BOOL dark = IsDarkThemeForPreference(theme);
    BOOL captureVisible = [args[@"captureVisible"] boolValue];

    if (!self.confirmPanel) {
        NSPanel *p = [[NSPanel alloc] initWithContentRect:NSMakeRect(0, 0, 384, 48)
            styleMask:(NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel)
            backing:NSBackingStoreBuffered defer:NO];
        ConfigureNonActivatingPanel(p, NO, captureVisible);
        NSVisualEffectView *vev = [[NSVisualEffectView alloc] initWithFrame:p.contentView.bounds];
        vev.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        vev.blendingMode = NSVisualEffectBlendingModeBehindWindow;
        vev.state = NSVisualEffectStateActive;
        vev.wantsLayer = YES;
        vev.layer.cornerRadius = 22.0;
        vev.layer.masksToBounds = YES;
        p.contentView = vev;

        NSTextField *t = [NSTextField labelWithString:@"Click"];
        t.font = [NSFont systemFontOfSize:12.5 weight:NSFontWeightSemibold];
        t.lineBreakMode = NSLineBreakByTruncatingTail;
        t.frame = NSMakeRect(16, 15, 176, 18);
        [vev addSubview:t];

        NSTextField *tm = [NSTextField labelWithString:@"3.0s · Tab"];
        tm.font = [NSFont monospacedDigitSystemFontOfSize:11.5 weight:NSFontWeightMedium];
        tm.frame = NSMakeRect(198, 15, 76, 18);
        [vev addSubview:tm];

        NSButton *allow = [NSButton buttonWithTitle:@"Tab" target:self action:@selector(onConfirmAllowClicked:)];
        allow.bezelStyle = NSBezelStyleRounded;
        allow.controlSize = NSControlSizeSmall;
        allow.frame = NSMakeRect(278, 10, 46, 28);
        [vev addSubview:allow];

        NSButton *deny = [NSButton buttonWithTitle:@"Esc" target:self action:@selector(onConfirmDenyClicked:)];
        deny.bezelStyle = NSBezelStyleRounded;
        deny.controlSize = NSControlSizeSmall;
        deny.frame = NSMakeRect(328, 10, 44, 28);
        [vev addSubview:deny];

        self.confirmPanel = p;
        self.confirmEffect = vev;
        self.confirmTitle = t;
        self.confirmTimerLabel = tm;
    } else {
        self.confirmPanel.sharingType = captureVisible ? NSWindowSharingReadOnly : NSWindowSharingNone;
    }

    self.confirmPanel.appearance = [NSAppearance appearanceNamed:(dark ? NSAppearanceNameDarkAqua : NSAppearanceNameAqua)];
    self.confirmEffect.material = dark ? NSVisualEffectMaterialHUDWindow : NSVisualEffectMaterialPopover;
    self.confirmTitle.textColor = dark ? [NSColor colorWithWhite:0.96 alpha:1.0] : [NSColor colorWithWhite:0.12 alpha:1.0];
    self.confirmTimerLabel.textColor = dark ? [NSColor colorWithWhite:0.74 alpha:1.0] : [NSColor colorWithWhite:0.35 alpha:1.0];

    self.confirmRequestId = [args[@"requestId"] isKindOfClass:NSString.class] ? args[@"requestId"] : @"";
    self.confirmTitle.stringValue = [args[@"label"] isKindOfClass:NSString.class] ? args[@"label"] : @"Confirm Action";
    double timeoutMs = [args[@"timeoutMs"] isKindOfClass:NSNumber.class] ? [args[@"timeoutMs"] doubleValue] : 3000.0;
    BOOL autoCountdown = [args[@"autoCountdown"] isKindOfClass:NSNumber.class] ? [args[@"autoCountdown"] boolValue] : NO;
    self.confirmDurationSec = fmax(0.5, timeoutMs / 1000.0);
    self.confirmDeadline = autoCountdown ? (CFAbsoluteTimeGetCurrent() + self.confirmDurationSec) : 0;
    self.confirmTimerLabel.stringValue = [NSString stringWithFormat:@"%.1fs · Tab", self.confirmDurationSec];

    NSScreen *scr = NSScreen.mainScreen ?: NSScreen.screens.firstObject;
    CGFloat w = 384.0, h = 48.0;
    CGFloat x = [args[@"x"] isKindOfClass:NSNumber.class] ? [args[@"x"] doubleValue] : 560.0;
    CGFloat y = [args[@"y"] isKindOfClass:NSNumber.class] ? [args[@"y"] doubleValue] : 380.0;
    NSRect frame = ScreenRectFromTopLeft(NSMakeRect(x, y, w, h), scr);
    [self.confirmPanel setFrame:frame display:YES];
    [self.confirmPanel orderFrontRegardless];
    self.confirmActive = YES;

    if (!self.confirmKeyMonitor) {
        __weak KlausOverlayManager *weakSelf = self;
        self.confirmKeyMonitor = [NSEvent addGlobalMonitorForEventsMatchingMask:NSEventMaskKeyDown handler:^(NSEvent *ev) {
            KlausOverlayManager *s = weakSelf;
            if (!s || !s.confirmActive) return;
            if (ev.keyCode == 48) { // Tab -> allow
                NSString *rid = s.confirmRequestId ?: @"";
                [s hideConfirmPill];
                EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"confirmPill", @"action": @"allow", @"requestId": rid, @"method": @"keyboard"});
            } else if (ev.keyCode == 53) { // Escape -> deny
                NSString *rid = s.confirmRequestId ?: @"";
                [s hideConfirmPill];
                EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"confirmPill", @"action": @"deny", @"requestId": rid, @"method": @"keyboard"});
            }
        }];
    }
    [self updateDisplayLinkState];

    return @{
        @"ok": @YES,
        @"visible": @YES,
        @"windowNumber": @(self.confirmPanel.windowNumber),
        @"sharingNone": (self.confirmPanel.sharingType == NSWindowSharingNone) ? @YES : @NO,
        @"hoverPauseSupported": @NO,
    };
}

// --- Surface 5: Native AppKit Spring Permission Guide ---

- (void)onPermOpenSettingsClicked:(id)sender {
    (void)sender;
    NSString *kind = self.permFocusedKind ?: @"accessibility";
    NSString *urlStr = [kind isEqualToString:@"screenRecording"]
        ? @"x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
        : @"x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";
    [NSWorkspace.sharedWorkspace openURL:[NSURL URLWithString:urlStr]];
    EmitOverlayEvent(@{@"event": @"overlayAction", @"surface": @"permissionGuide", @"action": @"openSettings", @"permission": kind});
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

    if (!self.permPanel) {
        NSPanel *p = [[NSPanel alloc] initWithContentRect:NSMakeRect(0, 0, 344, 246)
            styleMask:(NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel)
            backing:NSBackingStoreBuffered defer:NO];
        ConfigureNonActivatingPanel(p, NO, captureVisible);
        NSVisualEffectView *vev = [[NSVisualEffectView alloc] initWithFrame:p.contentView.bounds];
        vev.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        vev.blendingMode = NSVisualEffectBlendingModeBehindWindow;
        vev.state = NSVisualEffectStateActive;
        vev.wantsLayer = YES;
        vev.layer.cornerRadius = 18.0;
        vev.layer.masksToBounds = YES;
        p.contentView = vev;

        NSTextField *t = [NSTextField labelWithString:@""];
        t.font = [NSFont systemFontOfSize:14 weight:NSFontWeightBold];
        t.frame = NSMakeRect(18, 204, 308, 22);
        [vev addSubview:t];

        NSTextField *sub = [NSTextField wrappingLabelWithString:@""];
        sub.font = [NSFont systemFontOfSize:12 weight:NSFontWeightRegular];
        sub.frame = NSMakeRect(18, 158, 308, 42);
        [vev addSubview:sub];

        KlausDraggableAppView *drag = [[KlausDraggableAppView alloc] initWithFrame:NSMakeRect(18, 96, 308, 52)];
        drag.wantsLayer = YES;
        drag.layer.cornerRadius = 12.0;
        drag.layer.borderWidth = 1.0;
        NSImageView *iconView = [[NSImageView alloc] initWithFrame:NSMakeRect(10, 8, 36, 36)];
        iconView.image = [NSImage imageWithSystemSymbolName:@"app.badge.checkmark" accessibilityDescription:@"Klaus"];
        iconView.contentTintColor = [NSColor systemBlueColor];
        [drag addSubview:iconView];
        NSTextField *dragLbl = [NSTextField labelWithString:@"Drag Klaus.app into System Settings"];
        dragLbl.tag = 701;
        dragLbl.font = [NSFont systemFontOfSize:12 weight:NSFontWeightSemibold];
        dragLbl.frame = NSMakeRect(54, 17, 242, 18);
        [drag addSubview:dragLbl];
        [vev addSubview:drag];

        NSTextField *st = [NSTextField labelWithString:@""];
        st.font = [NSFont systemFontOfSize:11.5 weight:NSFontWeightMedium];
        st.frame = NSMakeRect(18, 62, 308, 20);
        [vev addSubview:st];

        NSButton *openBtn = [NSButton buttonWithTitle:@"Open System Settings" target:self action:@selector(onPermOpenSettingsClicked:)];
        openBtn.tag = 702;
        openBtn.bezelStyle = NSBezelStyleRounded;
        openBtn.keyEquivalent = @"\r";
        openBtn.frame = NSMakeRect(18, 16, 196, 32);
        [vev addSubview:openBtn];

        NSButton *closeBtn = [NSButton buttonWithTitle:@"Close" target:self action:@selector(onPermDismissClicked:)];
        closeBtn.tag = 703;
        closeBtn.bezelStyle = NSBezelStyleRounded;
        closeBtn.frame = NSMakeRect(226, 16, 100, 32);
        [vev addSubview:closeBtn];

        self.permPanel = p;
        self.permEffect = vev;
        self.permTitle = t;
        self.permSubtitle = sub;
        self.permStatusLabel = st;
        self.permDragView = drag;
    } else {
        self.permPanel.sharingType = captureVisible ? NSWindowSharingReadOnly : NSWindowSharingNone;
    }

    self.permPanel.appearance = [NSAppearance appearanceNamed:(dark ? NSAppearanceNameDarkAqua : NSAppearanceNameAqua)];
    self.permEffect.material = dark ? NSVisualEffectMaterialHUDWindow : NSVisualEffectMaterialPopover;
    self.permDragView.darkTheme = dark;
    self.permDragView.appBundlePath = [args[@"appBundlePath"] isKindOfClass:NSString.class] ? args[@"appBundlePath"] : @"/Applications/Klaus.app";
    self.permDragView.layer.backgroundColor = (dark ? [NSColor colorWithWhite:1.0 alpha:0.08] : [NSColor colorWithWhite:0.0 alpha:0.05]).CGColor;
    self.permDragView.layer.borderColor = (dark ? [NSColor colorWithWhite:1.0 alpha:0.18] : [NSColor colorWithWhite:0.0 alpha:0.12]).CGColor;

    BOOL axOk = AXIsProcessTrusted();
    BOOL srOk = CGPreflightScreenCaptureAccess();
    self.permTitle.stringValue = zh ? @"开启屏幕协作系统权限" : @"Enable Screen Companion Permissions";
    self.permSubtitle.stringValue = zh
        ? @"将下方 Klaus.app 图标拖入系统设置列表，或点击按钮直达对应权限面板。"
        : @"Drag the Klaus.app icon below into System Settings, or jump directly to the permission pane.";
    NSTextField *dragLbl = [self.permDragView viewWithTag:701];
    if (dragLbl) {
        dragLbl.stringValue = zh ? @"按住拖拽 Klaus.app 到系统设置列表" : @"Drag Klaus.app into System Settings";
        dragLbl.textColor = dark ? [NSColor colorWithWhite:0.95 alpha:1.0] : [NSColor colorWithWhite:0.14 alpha:1.0];
    }
    self.permStatusLabel.stringValue = zh
        ? [NSString stringWithFormat:@"辅助功能: %@   ·   屏幕录制: %@", axOk ? @"已开启" : @"待开启", srOk ? @"已开启" : @"待开启"]
        : [NSString stringWithFormat:@"Accessibility: %@  ·  Screen Recording: %@", axOk ? @"Ready" : @"Pending", srOk ? @"Ready" : @"Pending"];
    self.permTitle.textColor = dark ? [NSColor colorWithWhite:0.96 alpha:1.0] : [NSColor colorWithWhite:0.10 alpha:1.0];
    self.permSubtitle.textColor = dark ? [NSColor colorWithWhite:0.78 alpha:1.0] : [NSColor colorWithWhite:0.28 alpha:1.0];
    self.permStatusLabel.textColor = dark ? [NSColor colorWithRed:0.45 green:0.82 blue:1.0 alpha:1.0] : [NSColor colorWithRed:0.08 green:0.42 blue:0.86 alpha:1.0];
    NSButton *openBtn = [self.permEffect viewWithTag:702];
    if ([openBtn isKindOfClass:NSButton.class]) openBtn.title = zh ? @"打开系统设置" : @"Open System Settings";
    NSButton *closeBtn = [self.permEffect viewWithTag:703];
    if ([closeBtn isKindOfClass:NSButton.class]) closeBtn.title = zh ? @"关闭" : @"Close";

    NSScreen *scr = NSScreen.mainScreen ?: NSScreen.screens.firstObject;
    NSRect wa = scr ? scr.visibleFrame : NSMakeRect(0, 0, 1440, 900);
    CGFloat w = 344.0, h = 246.0;
    CGFloat x = NSMaxX(wa) - w - 24.0;
    CGFloat y = NSMaxY(wa) - h - 64.0;
    if ([args[@"settingsBounds"] isKindOfClass:NSDictionary.class]) {
        NSDictionary *sb = args[@"settingsBounds"];
        CGFloat sx = [sb[@"x"] doubleValue] + [sb[@"width"] doubleValue] + 16.0;
        CGFloat sy = [sb[@"y"] doubleValue] + 24.0;
        if (sx + w <= NSMaxX(wa)) {
            NSRect target = ScreenRectFromTopLeft(NSMakeRect(sx, sy, w, h), scr);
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

    NSData *png = nil;
    if ([surface isEqualToString:@"pointer"] || [surface isEqualToString:@"guide"]) {
        png = [metalSubView renderSnapshotPngData];
    } else {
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
        BOOL dark = IsDarkThemeForPreference([args[@"theme"] isKindOfClass:NSString.class] ? args[@"theme"] : self.themePref);
        NSBezierPath *bgPath = [NSBezierPath bezierPathWithRoundedRect:b xRadius:20.0 yRadius:20.0];
        [(dark ? [NSColor colorWithRed:0.09 green:0.11 blue:0.15 alpha:0.92] : [NSColor colorWithRed:0.95 green:0.96 blue:0.98 alpha:0.94]) setFill];
        [bgPath fill];
        if (metalSubView) {
            NSData *metalPng = [metalSubView renderSnapshotPngData];
            NSImage *metalImg = metalPng ? [[NSImage alloc] initWithData:metalPng] : nil;
            [metalImg drawInRect:b fromRect:NSZeroRect operation:NSCompositingOperationSourceOver fraction:1.0];
            // Render non-Metal child controls over the Metal surface without letting
            // NSVisualEffectView's opaque fallback fill obscure the Halo/Receipt shaders.
            for (NSView *sub in targetView.subviews) {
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
    [self.islandPanel orderOut:nil]; self.islandActive = NO; self.islandAnimating = NO;
    [self.receiptPanel orderOut:nil]; self.receiptActive = NO;
    [self.pointerPanel orderOut:nil]; self.pointerActive = NO;
    [self.guidePanel orderOut:nil];
    [self.guidePanel close];
    self.guidePanel = nil;
    self.guideInkView = nil;
    self.guideActive = NO;
    [self hideConfirmPill];
    [self.permPanel orderOut:nil]; self.permActive = NO;
    [self updateDisplayLinkState];
    if (_displayLink) {
        CVDisplayLinkStop(_displayLink);
        CVDisplayLinkRelease(_displayLink);
        _displayLink = NULL;
        self.displayLinkRunning = NO;
    }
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
