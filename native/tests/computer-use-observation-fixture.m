#define main KlausComputerUseHelperMain
#import "../computer-use/klaus-computer-use-helper.m"
#undef main
#include <assert.h>

static NSUInteger Assertions = 0;
static void Expect(BOOL value) { Assertions++; assert(value); }
static void Refuses(void (^run)(void), NSString *message) {
    BOOL refused = NO; @try { run(); } @catch (NSException *error) { refused = [error.reason containsString:message]; } Expect(refused);
}
static NSDictionary *App(NSString *path, int pid, int windows, BOOL regular) {
    return @{@"path": path, @"pid": @(pid), @"name": @"Fixture", @"bundleId": @"test.fixture", @"windowCount": @(windows), @"regular": @(regular)};
}
static NSDictionary *Info(int pid, int identifier, int layer, CGRect bounds) {
    return @{(__bridge NSString *)kCGWindowOwnerPID: @(pid), (__bridge NSString *)kCGWindowNumber: @(identifier),
        (__bridge NSString *)kCGWindowLayer: @(layer), (__bridge NSString *)kCGWindowBounds: CFBridgingRelease(CGRectCreateDictionaryRepresentation(bounds))};
}
static NSDictionary *DetailedInfo(int pid, int identifier, int layer, CGRect bounds, BOOL onscreen, NSString *ownerName, NSString *windowName) {
    NSMutableDictionary *entry = [Info(pid, identifier, layer, bounds) mutableCopy];
    entry[(__bridge NSString *)kCGWindowIsOnscreen] = @(onscreen);
    if (ownerName) entry[(__bridge NSString *)kCGWindowOwnerName] = ownerName;
    if (windowName) entry[(__bridge NSString *)kCGWindowName] = windowName;
    return entry;
}
int main(void) {
    @autoreleasepool {
        Parent = getppid(); StartedAt = CFAbsoluteTimeGetCurrent();
        NSString *path = @"/Applications/Fixture.app", *other = @"/Applications/Other Fixture.app";
        NSDictionary *first = App(path, 11, 1, YES), *second = App(path, 22, 1, YES), *helper = App(path, 33, 0, NO), *different = App(other, 44, 1, YES);
        Expect([SelectApplication(@[first, second], path, 22)[@"pid"] intValue] == 22);
        Expect([SelectApplication(@[first, helper], path, 999)[@"pid"] intValue] == 11);
        Expect([SelectApplication(@[first, different], path, 44)[@"pid"] intValue] == 11);
        Expect([SelectApplication(@[first, helper], @"Fixture", 999)[@"pid"] intValue] == 11);
        Expect(SelectApplication(@[different], path, 44) == nil);
        Refuses(^{ SelectApplication(@[first, second], path, 999); }, @"ambiguous");
        Refuses(^{ SelectApplication(@[first, different], @"test.fixture", 11); }, @"ambiguous");
        NSString *nestedPath = [path stringByAppendingString:@"/Contents/Helpers/Fixture.app"];
        NSDictionary *nested = App(nestedPath, 55, 1, YES);
        Expect([SelectApplication(@[first, nested], @"Fixture", 55) isEqual:first]);
        Expect([SelectApplication(@[first, nested], nestedPath, 11) isEqual:nested]);
        CGRect bounds = CGRectMake(-100, 20, 500, 300), moved = CGRectOffset(bounds, 10, 0);
        NSDictionary *window = Info(11, 101, 0, bounds), *dialog = Info(11, 202, 3, bounds), *foreign = Info(22, 303, 0, bounds);
        CGRect inset = CGRectInset(bounds, 12, 20);
        Expect([ResolveAppWindow(@[dialog, window, foreign], 11, 101, inset, NO) isEqual:window]);
        Expect(ResolveAppWindow(@[foreign], 11, 303, inset, NO) == nil);
        Expect([ResolveAppWindow(@[window, dialog, foreign], 11, 0, CGRectZero, YES) isEqual:window]);
        Expect([ResolveAppWindow(@[dialog, foreign], 11, 0, CGRectZero, YES) isEqual:dialog]);
        Expect([SelectWindow(@[window, dialog, foreign], 11, 202, bounds) isEqual:dialog]);
        Expect([SelectWindow(@[dialog, window, foreign], 11, 101, bounds) isEqual:window]);
        Expect([SelectWindow(@[dialog], 11, 0, bounds) isEqual:dialog]);
        Expect(SelectWindow(@[foreign], 11, 0, bounds) == nil);
        Expect(SelectWindow(@[window, dialog], 11, 999, bounds) == nil);
        Expect(SelectWindow(@[window], 11, 101, moved) == nil);
        Refuses(^{ SelectWindow(@[window, dialog], 11, 0, bounds); }, @"ambiguous");
        Expect([Keys()[@"backspace"] intValue] == 51); Expect([Keys()[@"delete"] intValue] == 117);
        Expect([Keys()[@"kp_enter"] intValue] == 76); Expect([Keys()[@"kp_add"] intValue] == 69);
        Expect(ModifierCode(@"shift_r") == 60); Expect(ModifierCode(@"control_r") == 62);
        Expect(ModifierCode(@"alt_r") == 61); Expect(ModifierCode(@"meta_r") == 54);
        Expect((HeldFlags(@[@60]) & NX_DEVICERSHIFTKEYMASK) && !(HeldFlags(@[@60]) & NX_DEVICELSHIFTKEYMASK));
        Expect((HeldFlags(@[@56]) & NX_DEVICELSHIFTKEYMASK) && !(HeldFlags(@[@56]) & NX_DEVICERSHIFTKEYMASK));
        Expect((HeldFlags(@[@56, @60]) & (NX_DEVICELSHIFTKEYMASK | NX_DEVICERSHIFTKEYMASK)) == (NX_DEVICELSHIFTKEYMASK | NX_DEVICERSHIFTKEYMASK));
        Expect(HeldFlags(@[]) == 0);
        Expect(Modifier(@"Control_L") == 0); Expect(Modifier(@"control_l") == kCGEventFlagMaskControl);
        Expect(SameRectangle(bounds, CGRectOffset(bounds, 1, 0)));
        Expect(!SameRectangle(bounds, CGRectOffset(bounds, 2, 0)));
        Expect(EventSource() == EventSource());
        CGEventSourceStateID privateState = CGEventSourceGetSourceStateID(EventSource());
        Expect(privateState != kCGEventSourceStateHIDSystemState);
        Expect(privateState != kCGEventSourceStateCombinedSessionState);
        CFRelease(InputSource); InputSource = NULL;

        CGPoint flippedPrimary = AppKitScreenPoint(CGPointMake(320, 180), 900);
        Expect(fabs(flippedPrimary.x - 320) < 0.001 && fabs(flippedPrimary.y - 720) < 0.001);
        CGPoint flippedUpperMonitor = AppKitScreenPoint(CGPointMake(-400, -540), 1080);
        Expect(fabs(flippedUpperMonitor.x - (-400)) < 0.001 && fabs(flippedUpperMonitor.y - 1620) < 0.001);

        NSDictionary *cuBorder = DetailedInfo(700, 901, 1000, bounds, YES, @"Klaus", @"Klaus Computer Use");
        NSDictionary *cuCursor = DetailedInfo(700, 902, 1000, bounds, YES, @"Klaus", @"Klaus Computer Use Cursor");
        NSDictionary *cuGuide = DetailedInfo(700, 905, 1000, bounds, YES, @"Klaus", @"Klaus Screen Guide");
        NSDictionary *cuPip = DetailedInfo(700, 903, 1000, bounds, YES, @"Klaus", @"KlausPIPPanel");
        NSDictionary *helperWin = DetailedInfo(701, 904, 1000, bounds, YES, @"klaus-computer-use-helper", @"");
        NSDictionary *finderWin = DetailedInfo(800, 412, 0, bounds, YES, @"Finder", @"Downloads");
        NSDictionary *floatingWin = DetailedInfo(801, 413, 3, bounds, YES, @"Spotlight", @"");
        NSDictionary *sameAppModal = DetailedInfo(11, 414, 0, bounds, YES, @"Fixture", @"Preferences");
        NSDictionary *sameAppUntitled = DetailedInfo(11, 415, 0, bounds, YES, @"Fixture", @"");
        NSDictionary *dockWin = DetailedInfo(802, 416, 20, bounds, YES, @"Dock", @"Dock");
        Expect(IsClickThroughHostOverlay(cuBorder, 700, 701));
        Expect(IsClickThroughHostOverlay(cuCursor, 700, 701));
        Expect(IsClickThroughHostOverlay(cuGuide, 700, 701));
        Expect(IsClickThroughHostOverlay(helperWin, 700, 701));
        Expect(!IsClickThroughHostOverlay(cuPip, 700, 701));
        Expect(!IsClickThroughHostOverlay(finderWin, 700, 701));

        KlausPointerPacing fastPacing = PointerPacingForSpeed(@"fast");
        KlausPointerPacing defaultPacing = PointerPacingForSpeed(nil);
        KlausPointerPacing unknownPacing = PointerPacingForSpeed(@"turbo");
        KlausPointerPacing mediumPacing = PointerPacingForSpeed(@"medium");
        KlausPointerPacing slowPacing = PointerPacingForSpeed(@"slow");
        Expect(fastPacing.moveSteps == 0 && fastPacing.dragSteps == 12 && fabs(fastPacing.settleDelay - 0.12) < 0.001);
        Expect(defaultPacing.moveSteps == 0 && defaultPacing.dragSteps == 12);
        Expect(unknownPacing.moveSteps == 0 && unknownPacing.dragSteps == 12);
        Expect(mediumPacing.moveSteps == 8 && mediumPacing.moveShortSteps == 3 && mediumPacing.dragSteps == 16 && fabs(mediumPacing.settleDelay - 0.14) < 0.001);
        Expect(slowPacing.moveSteps == 16 && slowPacing.moveShortSteps == 6 && slowPacing.dragSteps == 24 && fabs(slowPacing.settleDelay - 0.18) < 0.001);

        NSArray *hitWindows = @[cuBorder, cuPip, finderWin, floatingWin, sameAppModal, sameAppUntitled, dockWin];
        Expect([DescribePointerObstruction(hitWindows, 11, @"Fixture", 101, 412, @"com.apple.finder", 700)
            isEqualToString:@"Another window covers the requested point (Finder, window 412); read fresh app state"]);
        Expect([DescribePointerObstruction(hitWindows, 11, @"Fixture", 101, 413, @"com.apple.Spotlight", 700)
            isEqualToString:@"Another window covers the requested point (floating window of Spotlight, window 413); read fresh app state"]);
        Expect([DescribePointerObstruction(hitWindows, 11, @"Fixture", 101, 903, @"ai.klaus.desktop", 700)
            isEqualToString:@"Another window covers the requested point (Klaus floating panel, window 903); read fresh app state"]);
        Expect([DescribePointerObstruction(hitWindows, 11, @"Fixture", 101, 414, @"test.fixture", 700)
            isEqualToString:@"Another window covers the requested point (Fixture — \"Preferences\", window 414); read fresh app state"]);
        Expect([DescribePointerObstruction(hitWindows, 11, @"Fixture", 101, 415, @"test.fixture", 700)
            isEqualToString:@"Another window covers the requested point (window 415 of Fixture); read fresh app state"]);
        Expect([DescribePointerObstruction(hitWindows, 11, @"Fixture", 101, 416, @"com.apple.dock", 700)
            isEqualToString:@"Another window covers the requested point (Dock); read fresh app state"]);
        Expect([DescribePointerObstruction(hitWindows, 11, @"Fixture", 101, 0, @"", 700)
            isEqualToString:@"Another window covers the requested point; read fresh app state"]);

        CGRect offBounds = CGRectMake(80, 90, 960, 640), cacheBounds = CGRectMake(100, 100, 500, 500);
        NSDictionary *offSpaceWin = DetailedInfo(11, 501, 0, offBounds, NO, @"Fixture", @"Document");
        NSDictionary *closedBackingWin = DetailedInfo(11, 502, 0, cacheBounds, NO, @"Fixture", @"");
        NSDictionary *onScreenWin = DetailedInfo(11, 503, 0, offBounds, YES, @"Fixture", @"Visible");

        NSDictionary *skyLightOther = ClassifyWindowAvailability(@[], @[closedBackingWin, offSpaceWin], @[], 11, 0, ^KlausWindowSpaceState(CGWindowID wid) {
            return wid == 501 ? KlausWindowSpaceOther : KlausWindowSpaceUnordered;
        });
        Expect([skyLightOther[@"status"] isEqualToString:@"otherSpace"] && [skyLightOther[@"windowId"] unsignedIntValue] == 501);
        Expect([[UnavailableWindowErrorMessage(skyLightOther, @"Fixture") lowercaseString] containsString:@"another macos space"]);
        Expect([UnavailableWindowErrorMessage(skyLightOther, @"Fixture") containsString:@"window 501 of Fixture"]);

        NSDictionary *unorderedOnly = ClassifyWindowAvailability(@[], @[closedBackingWin], @[], 11, 0, ^KlausWindowSpaceState(CGWindowID wid) {
            (void)wid; return KlausWindowSpaceUnordered;
        });
        Expect(unorderedOnly == nil);

        NSDictionary *publicFallbackWithAxBounds = ClassifyWindowAvailability(
            @[],
            @[closedBackingWin, offSpaceWin],
            @[@{@"windowId": @0, @"minimized": @NO, @"bounds": Rectangle(offBounds)}],
            11,
            0,
            ^KlausWindowSpaceState(CGWindowID wid) { (void)wid; return KlausWindowSpaceUnknown; }
        );
        Expect([publicFallbackWithAxBounds[@"status"] isEqualToString:@"otherSpace"] && [publicFallbackWithAxBounds[@"windowId"] unsignedIntValue] == 501);

        NSDictionary *publicFallbackNoAxWindows = ClassifyWindowAvailability(@[], @[closedBackingWin], @[], 11, 0, ^KlausWindowSpaceState(CGWindowID wid) {
            (void)wid; return KlausWindowSpaceUnknown;
        });
        Expect(publicFallbackNoAxWindows == nil);

        NSDictionary *publicFallbackPinnedWindow = ClassifyWindowAvailability(@[], @[closedBackingWin, offSpaceWin], @[], 11, 501, ^KlausWindowSpaceState(CGWindowID wid) {
            (void)wid; return KlausWindowSpaceUnknown;
        });
        Expect([publicFallbackPinnedWindow[@"status"] isEqualToString:@"otherSpace"] && [publicFallbackPinnedWindow[@"windowId"] unsignedIntValue] == 501);

        NSDictionary *minimizedState = ClassifyWindowAvailability(
            @[],
            @[offSpaceWin],
            @[@{@"windowId": @501, @"minimized": @YES, @"bounds": Rectangle(offBounds)}],
            11,
            0,
            ^KlausWindowSpaceState(CGWindowID wid) { (void)wid; return KlausWindowSpaceUnknown; }
        );
        Expect([minimizedState[@"status"] isEqualToString:@"minimized"] && [minimizedState[@"windowId"] unsignedIntValue] == 501);
        Expect([UnavailableWindowErrorMessage(minimizedState, @"Fixture") containsString:@"only has minimized windows in the Dock"]);

        NSDictionary *onScreenState = ClassifyWindowAvailability(
            @[onScreenWin],
            @[onScreenWin],
            @[@{@"windowId": @503, @"minimized": @NO, @"bounds": Rectangle(offBounds)}],
            11,
            0,
            NULL
        );
        Expect([onScreenState[@"status"] isEqualToString:@"onScreen"] && [onScreenState[@"windowId"] unsignedIntValue] == 503);

        const KlausSkyLightSymbols *loaded = LoadSkyLightSymbols();
        Expect(loaded != NULL);
        setenv("KLAUS_COMPUTER_USE_DISABLE_PRIVATE_SPI", "1", 1);
        Expect(PrivateSpiDisabled() && SpaceSwitchDisabled() && ActiveSkyLight() == NULL);
        unsetenv("KLAUS_COMPUTER_USE_DISABLE_PRIVATE_SPI");
        setenv("KLAUS_COMPUTER_USE_DISABLE_SPACE_SWITCH", "1", 1);
        Expect(!PrivateSpiDisabled() && SpaceSwitchDisabled() && ActiveSkyLight() != NULL);
        unsetenv("KLAUS_COMPUTER_USE_DISABLE_SPACE_SWITCH");

        printf("{\"assertions\":%lu,\"realInputPosts\":0,\"realPrompts\":0}\n", (unsigned long)Assertions);
    }
    return 0;
}
