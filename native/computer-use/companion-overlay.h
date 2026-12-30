#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

typedef void (^KlausOverlayEventEmitter)(NSDictionary *event);

void KlausOverlaySetEventEmitter(KlausOverlayEventEmitter _Nullable emitter);
BOOL KlausOverlayHandlesMethod(NSString *method);
NSDictionary *KlausOverlayHandleRpc(NSString *method, NSDictionary *args);
void KlausOverlayDodgePoint(double screenX, double screenY);
void KlausOverlayShutdown(void);

NS_ASSUME_NONNULL_END
