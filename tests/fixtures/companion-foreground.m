#import <AppKit/AppKit.h>

// Exercise a real application launch, followed by two changes without any
// application switch. Do not synthesize input or contact other windows.
int main(void) {
    @autoreleasepool {
        NSApplication *app = NSApplication.sharedApplication;
        [app setActivationPolicy:NSApplicationActivationPolicyRegular];
        [app finishLaunching];
        NSWindow *(^makeWindow)(NSString *, CGFloat) = ^NSWindow *(NSString *title, CGFloat x) {
            NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(x, 240, 290, 135)
                styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:NO];
            window.restorable = NO;
            window.title = title;
            return window;
        };
        NSWindow *first = makeWindow(@"First test window", 420);
        NSWindow *second = makeWindow(@"Second test window", 480);
        [first makeKeyAndOrderFront:nil];
        [app activate];
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 700 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
            first.title = @"Renamed test window";
        });
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 1300 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
            [second makeKeyAndOrderFront:nil];
        });
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 2100 * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
            [second orderOut:nil];
            [first orderOut:nil];
            [app terminate:nil];
        });
        [app run];
    }
    return 0;
}
