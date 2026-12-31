#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

typedef void (^KlausOverlayEventEmitter)(NSDictionary *event);

typedef struct {
    BOOL active;
    BOOL hadIsland;
    BOOL prevIgnoresMouse;
    double prevAlpha;
    BOOL wasDimmed;
} KlausPointerPassthroughState;

void KlausOverlaySetEventEmitter(KlausOverlayEventEmitter _Nullable emitter);
BOOL KlausOverlayHandlesMethod(NSString *method);
NSDictionary *KlausOverlayHandleRpc(NSString *method, NSDictionary *args);
void KlausOverlayDodgePoint(double screenX, double screenY);
KlausPointerPassthroughState KlausOverlayBeginPointerPassthrough(double screenX, double screenY);
void KlausOverlayEndPointerPassthrough(KlausPointerPassthroughState state);
BOOL KlausOverlayHandleVirtualKeyEvent(int64_t keyCode, NSString *text, BOOL hasCmd, BOOL hasShift, BOOL hasAlt, BOOL hasCtrl, BOOL isRepeat);
BOOL KlausOverlayIsIslandVisible(void);
BOOL KlausOverlayIsInputFocused(void);
int KlausWriteSymbolMasks(void);
void KlausOverlayShutdown(void);

NS_ASSUME_NONNULL_END
