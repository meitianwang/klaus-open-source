#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <Carbon/Carbon.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <CoreImage/CoreImage.h>
#import <CoreAudio/CoreAudio.h>
#import <VideoToolbox/VideoToolbox.h>
#import <AVFoundation/AVFoundation.h>
#import <IOKit/IOKitLib.h>
#import <IOKit/hidsystem/IOHIDLib.h>
#import <IOKit/hidsystem/IOHIDParameter.h>
#import "lockscreen.h"
#import "companion-overlay.h"
#include <signal.h>
#include <stdlib.h>
#include <unistd.h>
#include <time.h>
#include <dlfcn.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <fcntl.h>
#include <errno.h>
#include <malloc/malloc.h>
#include <sys/mman.h>
#include <libproc.h>
#include <pthread.h>
#include <stdatomic.h>
#import <IOKit/hidsystem/IOLLEvent.h>

// One request, one OS operation. The host owns approval, sessions and tree history.
static volatile sig_atomic_t Cancelled = 0;
static pid_t Parent = 0;
static double PostedAt = 0;
static double StartedAt = 0;
static double OperationDeadline = 118;
static double CooldownUntil = 0;
static BOOL ActionStarted = NO;
static BOOL LastUnicodeEndedWithSpace = NO;
static CGEventSourceRef InputSource = NULL;
static void Stop(int value) { (void)value; Cancelled = 1; }
static void Fail(NSString *message) { @throw [NSException exceptionWithName:@"ComputerUse" reason:message userInfo:nil]; }
static void Check(void) {
    if (Cancelled || getppid() != Parent) Fail(@"Computer Use operation was cancelled");
    if (CFAbsoluteTimeGetCurrent() - StartedAt > OperationDeadline) Fail(@"Computer Use native operation exceeded its deadline");
}
static NSString *Text(id value) { return [value isKindOfClass:NSString.class] ? value : @""; }
static NSDictionary *Dict(id value) { return [value isKindOfClass:NSDictionary.class] ? value : @{}; }
static double NowMs(void) { return NSDate.date.timeIntervalSince1970 * 1000; }
static double Numeric(id value, double minimum, double maximum) {
    if (![value isKindOfClass:NSNumber.class] || CFGetTypeID((__bridge CFTypeRef)value) == CFBooleanGetTypeID()) Fail(@"Invalid native numeric argument");
    double number = [value doubleValue]; if (!isfinite(number) || number < minimum || number > maximum) Fail(@"Native numeric argument is outside its range"); return number;
}
static void HighResSleepSeconds(double seconds) {
    if (seconds <= 0.0) return;
    double end = CFAbsoluteTimeGetCurrent() + seconds;
    for (;;) {
        double remaining = end - CFAbsoluteTimeGetCurrent();
        if (remaining <= 0.0) break;
        Check();
        double slice = remaining > 0.01 ? 0.01 : remaining;
        struct timespec ts;
        ts.tv_sec = (time_t)slice;
        ts.tv_nsec = (long)((slice - (double)ts.tv_sec) * 1e9);
        if (ts.tv_sec == 0 && ts.tv_nsec < 50000) ts.tv_nsec = 50000;
        nanosleep(&ts, NULL);
    }
}
static void WaitUntil(BOOL (^ready)(void), double seconds) {
    double limit = CFAbsoluteTimeGetCurrent() + seconds;
    while (!ready()) {
        Check();
        double remaining = limit - CFAbsoluteTimeGetCurrent();
        if (remaining <= 0.0) Fail(@"Computer Use OS response timed out");
        double slice = remaining > 0.0005 ? 0.0005 : remaining;
        [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:slice]];
    }
}
static void Pause(double seconds) {
    if (seconds <= 0.0) return;
    if (seconds <= 0.05) {
        HighResSleepSeconds(seconds);
        return;
    }
    double end = CFAbsoluteTimeGetCurrent() + seconds;
    WaitUntil(^BOOL { return CFAbsoluteTimeGetCurrent() >= end; }, seconds + 0.1);
}
static NSString *Clean(id value) {
    NSString *text = [value isKindOfClass:NSString.class] ? value : [value isKindOfClass:NSNumber.class] ? [value stringValue] : @"";
    text = [[text componentsSeparatedByCharactersInSet:NSCharacterSet.newlineCharacterSet] componentsJoinedByString:@" "];
    return text.length > 4096 ? [text substringToIndex:4096] : text;
}
static id CopyAttribute(AXUIElementRef element, CFStringRef attribute) {
    Check(); AXUIElementSetMessagingTimeout(element, 0.25); CFTypeRef value = NULL;
    AXError error = AXUIElementCopyAttributeValue(element, attribute, &value);
    if (error != kAXErrorSuccess && error != kAXErrorAttributeUnsupported && error != kAXErrorNoValue
        && CFEqual(attribute, kAXChildrenAttribute) && [NSProcessInfo.processInfo.environment[@"KLAUS_COMPUTER_USE_DIAGNOSTICS"] isEqualToString:@"1"]) fprintf(stderr, "accessibility children read: %d\n", (int)error);
    if (error != kAXErrorSuccess || !value) return nil;
    return CFBridgingRelease(value);
}
static NSString *Attribute(AXUIElementRef element, CFStringRef name) { return Clean(CopyAttribute(element, name)); }
static NSArray *Children(AXUIElementRef element, CFStringRef name) { id value = CopyAttribute(element, name); return [value isKindOfClass:NSArray.class] ? value : @[]; }
static BOOL IsElement(id value) { return value && CFGetTypeID((__bridge CFTypeRef)value) == AXUIElementGetTypeID(); }
static CGRect ElementBounds(AXUIElementRef element) {
    id p = CopyAttribute(element, kAXPositionAttribute), s = CopyAttribute(element, kAXSizeAttribute); CGPoint point = CGPointZero; CGSize size = CGSizeZero;
    if (p && CFGetTypeID((__bridge CFTypeRef)p) == AXValueGetTypeID()) AXValueGetValue((__bridge AXValueRef)p, kAXValueCGPointType, &point);
    if (s && CFGetTypeID((__bridge CFTypeRef)s) == AXValueGetTypeID()) AXValueGetValue((__bridge AXValueRef)s, kAXValueCGSizeType, &size);
    return (CGRect){ point, size };
}
static NSDictionary *Rectangle(CGRect frame) { return @{@"x": @(frame.origin.x), @"y": @(frame.origin.y), @"width": @(frame.size.width), @"height": @(frame.size.height)}; }
static CGRect ReadRectangle(NSDictionary *value) {
    return CGRectMake(Numeric(value[@"x"], -1000000, 1000000), Numeric(value[@"y"], -1000000, 1000000), Numeric(value[@"width"], 1, 100000), Numeric(value[@"height"], 1, 100000));
}
static BOOL SameRectangle(CGRect a, CGRect b) {
    return fabs(a.origin.x - b.origin.x) < 2 && fabs(a.origin.y - b.origin.y) < 2 && fabs(a.size.width - b.size.width) < 2 && fabs(a.size.height - b.size.height) < 2;
}
static NSDictionary *CaptureDiagnosticWindow(NSDictionary *window) {
    if (!window) return @{@"exists": @NO};
    CGRect bounds = CGRectZero;
    BOOL hasBounds = CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)window[(__bridge NSString *)kCGWindowBounds], &bounds);
    return @{@"exists": @YES, @"pid": window[(__bridge NSString *)kCGWindowOwnerPID] ?: @0,
        @"windowId": window[(__bridge NSString *)kCGWindowNumber] ?: @0, @"layer": window[(__bridge NSString *)kCGWindowLayer] ?: @0,
        @"onScreen": [window[(__bridge NSString *)kCGWindowIsOnscreen] boolValue] ? @YES : @NO, @"bounds": hasBounds ? Rectangle(bounds) : (id)NSNull.null};
}
static void AppshotWindowDiagnostic(NSString *phase, pid_t pid, CGWindowID identifier, CGRect expected, NSArray *onScreen) {
    if (![NSProcessInfo.processInfo.environment[@"KLAUS_COMPUTER_USE_DIAGNOSTICS"] isEqualToString:@"1"]) return;
    NSDictionary *visible = nil;
    for (NSDictionary *window in onScreen) if ([window[(__bridge NSString *)kCGWindowNumber] unsignedIntValue] == identifier) { visible = window; break; }
    NSArray *known = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow, identifier));
    NSDictionary *same = nil;
    for (NSDictionary *window in known) if ([window[(__bridge NSString *)kCGWindowNumber] unsignedIntValue] == identifier) { same = window; break; }
    NSDictionary *event = @{@"event": @"appshot-window-diagnostic", @"phase": phase, @"at": @(NowMs()),
        @"helperPid": @(getpid()), @"parentPid": @(Parent), @"foregroundPid": @(NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier),
        @"expectedPid": @(pid), @"expectedWindowId": @(identifier), @"expectedBounds": Rectangle(expected),
        @"sameWindow": CaptureDiagnosticWindow(same), @"onScreenSameWindow": CaptureDiagnosticWindow(visible)};
    NSData *encoded = [NSJSONSerialization dataWithJSONObject:event options:0 error:nil];
    if (encoded && encoded.length < 8192) fprintf(stderr, "%s\n", [[NSString alloc] initWithData:encoded encoding:NSUTF8StringEncoding].UTF8String);
}
static NSString *CanonicalPath(NSString *path) {
    if (!path.length) return @"";
    char *resolved = realpath(path.fileSystemRepresentation, NULL);
    if (!resolved) return path.stringByStandardizingPath;
    NSString *value = [NSString stringWithUTF8String:resolved]; free(resolved); return value ?: @"";
}
static BOOL IsFocusedElementSecureTextField(void) {
    if (!AXIsProcessTrusted()) return NO;
    AXUIElementRef systemWide = AXUIElementCreateSystemWide();
    if (!systemWide) return NO;
    AXUIElementSetMessagingTimeout(systemWide, 0.05f);
    CFTypeRef focusedRef = NULL;
    BOOL isSecure = NO;
    if (AXUIElementCopyAttributeValue(systemWide, kAXFocusedUIElementAttribute, &focusedRef) == kAXErrorSuccess && focusedRef) {
        if (CFGetTypeID(focusedRef) == AXUIElementGetTypeID()) {
            AXUIElementRef focusedEl = (AXUIElementRef)focusedRef;
            AXUIElementSetMessagingTimeout(focusedEl, 0.05f);
            CFTypeRef subroleRef = NULL;
            if (AXUIElementCopyAttributeValue(focusedEl, kAXSubroleAttribute, &subroleRef) == kAXErrorSuccess && subroleRef) {
                if (CFGetTypeID(subroleRef) == CFStringGetTypeID()
                    && CFEqual(subroleRef, CFSTR("AXSecureTextField"))) {
                    isSecure = YES;
                }
                CFRelease(subroleRef);
            }
        }
        CFRelease(focusedRef);
    }
    CFRelease(systemWide);
    return isSecure;
}
static double CachedSecureFieldAt = 0;
static BOOL CachedSecureFieldFocused = NO;
static BOOL IsFocusedElementSecureTextFieldCached(BOOL forceFresh) {
    double now = CFAbsoluteTimeGetCurrent();
    if (!forceFresh && CachedSecureFieldAt > 0 && (now - CachedSecureFieldAt) < 0.15) {
        return CachedSecureFieldFocused;
    }
    BOOL focused = IsFocusedElementSecureTextField();
    CachedSecureFieldFocused = focused;
    CachedSecureFieldAt = now;
    return focused;
}
static NSDictionary *SecureInputStatusEx(BOOL forceFreshAx) {
    if ([NSProcessInfo.processInfo.environment[@"KLAUS_TEST_SIMULATE_SECURE_INPUT"] isEqualToString:@"1"]) {
        return @{@"active": @YES, @"secureTextFieldFocused": @YES, @"simulated": @YES};
    }
    BOOL active = IsSecureEventInputEnabled() ? YES : NO;
    BOOL secureFieldFocused = NO;
    pid_t ownerPid = 0;
    CFDictionaryRef session = CGSessionCopyCurrentDictionary();
    if (session) {
        id rawPid = ((__bridge NSDictionary *)session)[@"kCGSSessionSecureInputPID"];
        if ([rawPid isKindOfClass:NSNumber.class]) {
            ownerPid = (pid_t)[rawPid intValue];
            if (ownerPid > 0) active = YES;
        }
        CFRelease(session);
    }
    if (!active && IsFocusedElementSecureTextFieldCached(forceFreshAx)) {
        active = YES;
        secureFieldFocused = YES;
    }
    NSMutableDictionary *out = [@{@"active": active ? @YES : @NO, @"secureTextFieldFocused": secureFieldFocused ? @YES : @NO} mutableCopy];
    if (ownerPid > 0) out[@"pid"] = @(ownerPid);
    return out;
}
static NSDictionary *SecureInputStatus(void) {
    return SecureInputStatusEx(YES);
}
static void GuardSecureInputForDesktopInput(void) {
    NSDictionary *status = SecureInputStatusEx(YES);
    if ([status[@"active"] boolValue]) {
        Fail(@"macOS Secure Input is currently active (for example in a password field); desktop input is blocked until Secure Input ends.");
    }
}
static void GuardSecureInputForKeyboard(void) {
    NSDictionary *status = SecureInputStatusEx(YES);
    if ([status[@"active"] boolValue]) {
        Fail(@"macOS Secure Input is currently active (for example in a password field); keyboard input is blocked until Secure Input ends.");
    }
}
static BOOL IsPrivacyProtectedBundleId(NSString *bundleId) {
    if (!bundleId.length) return NO;
    static NSSet<NSString *> *protectedBundles = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        protectedBundles = [NSSet setWithArray:@[
            @"com.apple.keychainaccess",
            @"com.apple.passwords",
            @"com.1password.1password",
            @"com.1password.safari",
            @"com.bitwarden.desktop",
            @"com.dashlane.dashlanephonefinal",
            @"com.lastpass.lastpass",
            @"com.nordsec.nordpass",
            @"me.proton.pass.electron",
            @"me.proton.pass.catalyst",
            @"com.apple.screencontinuity",
            @"com.apple.terminal",
            @"com.googlecode.iterm2",
            @"dev.warp.warp-stable",
            @"net.kovidgoyal.kitty",
            @"com.github.wez.wezterm",
            @"com.mitchellh.ghostty",
            @"com.raphaelamorim.rio",
            @"dev.commandline.waveterm",
            @"com.duckduckgo.macos.browser",
            @"com.apple.securityagent",
            @"com.apple.localauthenticationremoteservice",
            @"com.apple.usernotificationcenter",
        ]];
    });
    return [protectedBundles containsObject:bundleId.lowercaseString];
}
static BOOL IsKnownBrowserBundleId(NSString *bundleId) {
    if (!bundleId.length) return NO;
    static NSSet<NSString *> *browserBundles = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        browserBundles = [NSSet setWithArray:@[
            @"com.apple.safari",
            @"com.apple.safaritechnologypreview",
            @"com.google.chrome",
            @"com.google.chrome.canary",
            @"com.google.chrome.beta",
            @"com.google.chrome.dev",
            @"org.chromium.chromium",
            @"com.microsoft.edgemac",
            @"com.microsoft.edgemac.beta",
            @"com.microsoft.edgemac.dev",
            @"com.microsoft.edgemac.canary",
            @"org.mozilla.firefox",
            @"org.mozilla.firefoxdeveloperedition",
            @"org.mozilla.nightly",
            @"com.brave.browser",
            @"com.brave.browser.beta",
            @"com.brave.browser.nightly",
            @"company.thebrowser.browser",
            @"com.operasoftware.opera",
            @"com.vivaldi.vivaldi",
            @"com.kagi.kagimacos",
            @"app.zen-browser.zen",
            @"com.duckduckgo.macos.browser",
            @"com.operasoftware.operagx",
            @"org.torproject.torbrowser",
            @"net.mullvad.mullvadbrowser",
            @"org.mozilla.librewolf",
            @"one.ablaze.floorp",
            @"net.waterfox.waterfox",
            @"ru.yandex.desktop.yandex-browser",
            @"com.naver.whale",
            @"com.sigmaos.sigmaos.macos",
            @"com.sidekick.browser",
        ]];
    });
    return [browserBundles containsObject:bundleId.lowercaseString];
}
static BOOL IsPrivateBrowsingTitleForBundle(NSString *title, NSString *bundleId) {
    if (!title.length) return NO;
    NSString *lower = title.lowercaseString;
    static NSArray<NSString *> *unambiguous = nil;
    static NSArray<NSString *> *browserScoped = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        unambiguous = @[
            @"private browsing", @"inprivate", @"incognito", @"private window",
            @"navigation priv\u00e9e", @"privates surfen", @"inkognito",
            @"navegaci\u00f3n privada", @"navigazione anonima", @"navigazione in incognito",
            @"navega\u00e7\u00e3o privada", @"priv\u00e9navigatie", @"tryb prywatny",
            @"\u0440\u0435\u0436\u0438\u043c \u0438\u043d\u043a\u043e\u0433\u043d\u0438\u0442\u043e",
            @"\u043f\u0440\u0438\u0432\u0430\u0442\u043d\u044b\u0439 \u043f\u0440\u043e\u0441\u043c\u043e\u0442\u0440",
            @"privatno pregledavanje",
            @"gizli pencere", @"gizli gezinme",
            @"privat surf", @"privat vindue", @"privat vindu", @"yksityinen selaus",
            @"anonymn\u00ed okno", @"inkognit\u00f3 m\u00f3d", @"fereastr\u0103 privat\u0103",
            @"duy\u1ec7t web ri\u00eang t\u01b0", @"c\u1eeda s\u1ed5 \u1ea9n danh",
            @"\u0e42\u0e2b\u0e21\u0e14\u0e44\u0e21\u0e48\u0e23\u0e30\u0e1a\u0e38\u0e15\u0e31\u0e27\u0e15\u0e19",
            @"\u0627\u0644\u062a\u0635\u0641\u062d \u0627\u0644\u062e\u0627\u0635",
            @"\u03b9\u03b4\u03b9\u03c9\u03c4\u03b9\u03ba\u03ae \u03c0\u03b5\u03c1\u03b9\u03ae\u03b3\u03b7\u03c3\u03b7",
            @"\u30d7\u30e9\u30a4\u30d9\u30fc\u30c8\u30d6\u30e9\u30a6\u30ba",
            @"\u30d7\u30e9\u30a4\u30d9\u30fc\u30c8", @"\u30b7\u30fc\u30af\u30ec\u30c3\u30c8",
            @"\uc2dc\ud06c\ub9bf", @"\uc0ac\uc0dd\ud65c \ubcf4\ud638",
            @"\u65e0\u75d5\u6d4f\u89c8", @"\u7121\u75d5\u700f\u89bd",
            @"\u65e0\u75d5\u6a21\u5f0f", @"\u7121\u75d5\u6a21\u5f0f",
            @"\u65e0\u75d5\u7a97\u53e3", @"\u7121\u75d5\u8996\u7a97",
            @"\u9690\u79c1\u6d4f\u89c8", @"\u96b1\u79c1\u700f\u89bd",
            @"\u9690\u79c1\u7a97\u53e3", @"\u96b1\u79c1\u8996\u7a97",
            @"\u79c1\u5bc6\u6d4f\u89c8", @"\u79c1\u5bc6\u700f\u89bd",
            @"\u79c1\u4eba\u6d4f\u89c8", @"\u79c1\u4eba\u700f\u89bd",
        ];
        browserScoped = @[
            @"(private)", @"[private]", @"- private", @"\u2014 private", @"\u2013 private",
            @"\u65e0\u75d5", @"\u7121\u75d5", @"gizli",
        ];
    });
    for (NSString *marker in unambiguous) {
        if ([lower containsString:marker]) return YES;
    }
    if (IsKnownBrowserBundleId(bundleId)) {
        for (NSString *marker in browserScoped) {
            if ([lower containsString:marker]) return YES;
        }
    }
    return NO;
}
static BOOL IsSymbolicHotkeySpec(NSString *spec) {
    NSArray<NSString *> *parts = [spec.lowercaseString componentsSeparatedByString:@"+"];
    if (parts.count < 2) return NO;
    NSString *mainKey = [parts.lastObject stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet];
    if ([mainKey isEqualToString:@"esc"]) mainKey = @"escape";
    NSMutableSet<NSString *> *mods = [NSMutableSet set];
    for (NSUInteger i = 0; i + 1 < parts.count; i++) {
        NSString *p = [parts[i] stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceCharacterSet];
        if ([p isEqualToString:@"super"] || [p isEqualToString:@"meta"] || [p isEqualToString:@"cmd"]
            || [p isEqualToString:@"command"] || [p isEqualToString:@"controlormeta"]
            || [p isEqualToString:@"super_l"] || [p isEqualToString:@"super_r"]
            || [p isEqualToString:@"meta_l"] || [p isEqualToString:@"meta_r"]) {
            [mods addObject:@"super"];
        } else if ([p isEqualToString:@"ctrl"] || [p isEqualToString:@"control"]
            || [p isEqualToString:@"control_l"] || [p isEqualToString:@"control_r"]) {
            [mods addObject:@"ctrl"];
        } else if ([p isEqualToString:@"alt"] || [p isEqualToString:@"option"]
            || [p isEqualToString:@"alt_l"] || [p isEqualToString:@"alt_r"]) {
            [mods addObject:@"alt"];
        } else if ([p isEqualToString:@"shift"] || [p isEqualToString:@"shift_l"] || [p isEqualToString:@"shift_r"]) {
            [mods addObject:@"shift"];
        } else {
            return NO;
        }
    }
    NSArray<NSString *> *sorted = [[mods allObjects] sortedArrayUsingSelector:@selector(compare:)];
    NSString *canonical = [[sorted arrayByAddingObject:mainKey] componentsJoinedByString:@"+"];
    static NSSet<NSString *> *symbolic = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        symbolic = [NSSet setWithArray:@[
            @"super+space", @"alt+super+space", @"ctrl+space", @"alt+ctrl+space",
            @"super+tab", @"shift+super+tab", @"ctrl+super+q", @"alt+super+escape",
            @"ctrl+up", @"ctrl+down", @"ctrl+left", @"ctrl+right",
            @"shift+super+3", @"shift+super+4", @"shift+super+5",
            @"ctrl+shift+super+3", @"ctrl+shift+super+4",
        ]];
    });
    return [symbolic containsObject:canonical];
}
static NSMutableOrderedSet<NSNumber *> *SyntheticHeldKeysSet(void) {
    static NSMutableOrderedSet<NSNumber *> *set = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ set = [[NSMutableOrderedSet alloc] init]; });
    return set;
}
static NSMutableSet<NSNumber *> *SyntheticHeldMouseSet(void) {
    static NSMutableSet<NSNumber *> *set = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ set = [[NSMutableSet alloc] init]; });
    return set;
}
static CGPoint SyntheticMouseLastPoint = { 0.0, 0.0 };
static BOOL IsSyntheticKeyHeld(CGKeyCode kc) {
    return [SyntheticHeldKeysSet() containsObject:@(kc)];
}
static BOOL HasAnySyntheticMouseHeld(void) {
    return SyntheticHeldMouseSet().count > 0;
}
static CGMouseButton PrimarySyntheticMouseButton(void) {
    if ([SyntheticHeldMouseSet() containsObject:@(kCGMouseButtonRight)]) return kCGMouseButtonRight;
    if ([SyntheticHeldMouseSet() containsObject:@(kCGMouseButtonCenter)]) return kCGMouseButtonCenter;
    return kCGMouseButtonLeft;
}
static CGEventFlags ExpectedSyntheticModifierMask(void) {
    CGEventFlags mask = 0;
    for (NSNumber *item in SyntheticHeldKeysSet()) {
        switch (item.unsignedShortValue) {
            case 54: case 55: mask |= kCGEventFlagMaskCommand; break;
            case 56: case 60: mask |= kCGEventFlagMaskShift; break;
            case 59: case 62: mask |= kCGEventFlagMaskControl; break;
            case 58: case 61: mask |= kCGEventFlagMaskAlternate; break;
            case 63: mask |= kCGEventFlagMaskSecondaryFn; break;
        }
    }
    return mask;
}
static void GuardSymbolicHotkeyInvocation(NSString *spec, NSDictionary *args) {
    if (!IsSymbolicHotkeySpec(spec)) return;
    if (![args[@"allowSymbolicHotkeys"] boolValue]) {
        Fail([NSString stringWithFormat:@"System symbolic hotkey '%@' is blocked by default for safety.", spec]);
    }
    if (HasAnySyntheticMouseHeld()
        || CGEventSourceButtonState(kCGEventSourceStateHIDSystemState, kCGMouseButtonLeft)
        || CGEventSourceButtonState(kCGEventSourceStateHIDSystemState, kCGMouseButtonRight)
        || CGEventSourceButtonState(kCGEventSourceStateHIDSystemState, kCGMouseButtonCenter)) {
        Fail([NSString stringWithFormat:@"Cannot trigger system symbolic hotkey '%@' while a mouse button is held down.", spec]);
    }
    CGEventFlags heldFlags = CGEventSourceFlagsState(kCGEventSourceStateHIDSystemState);
    CGEventFlags modifierMask = kCGEventFlagMaskCommand | kCGEventFlagMaskControl
        | kCGEventFlagMaskAlternate | kCGEventFlagMaskShift | kCGEventFlagMaskSecondaryFn;
    CGEventFlags unexpectedFlags = (heldFlags & modifierMask) & ~ExpectedSyntheticModifierMask();
    if (unexpectedFlags != 0) {
        Fail([NSString stringWithFormat:@"Cannot trigger system symbolic hotkey '%@' while a physical keyboard modifier is held down.", spec]);
    }
    for (CGKeyCode kc = 0; kc < 128; kc++) {
        if (!IsSyntheticKeyHeld(kc) && CGEventSourceKeyState(kCGEventSourceStateHIDSystemState, kc)) {
            Fail([NSString stringWithFormat:@"Cannot trigger system symbolic hotkey '%@' while a physical keyboard key is held down.", spec]);
        }
    }
}
static void GuardNoMouseHeld(void) {
    if (HasAnySyntheticMouseHeld()
        || CGEventSourceButtonState(kCGEventSourceStateHIDSystemState, kCGMouseButtonLeft)
        || CGEventSourceButtonState(kCGEventSourceStateHIDSystemState, kCGMouseButtonRight)
        || CGEventSourceButtonState(kCGEventSourceStateHIDSystemState, kCGMouseButtonCenter)) {
        Fail(@"A mouse button is already held; leave physical input untouched");
    }
}
static CGRect DesktopVirtualBounds(void) {
    CGDirectDisplayID displayIds[16];
    uint32_t displayCount = 0;
    if (CGGetActiveDisplayList(16, displayIds, &displayCount) != kCGErrorSuccess || displayCount == 0) {
        Fail(@"No active displays are available");
    }
    CGRect bounds = CGRectNull;
    for (uint32_t i = 0; i < displayCount; i++) {
        CGRect rect = CGDisplayBounds(displayIds[i]);
        if (CGRectIsEmpty(rect)) continue;
        bounds = CGRectIsNull(bounds) ? rect : CGRectUnion(bounds, rect);
    }
    if (CGRectIsNull(bounds) || CGRectIsEmpty(bounds)) {
        Fail(@"No active displays are available");
    }
    return bounds;
}
static CGPoint DesktopValidatedPoint(NSDictionary *coordDict, CGRect virtualBounds) {
    double x = Numeric(coordDict[@"x"], -100000, 100000);
    double y = Numeric(coordDict[@"y"], -100000, 100000);
    double minX = virtualBounds.origin.x - 1.0;
    double maxX = virtualBounds.origin.x + virtualBounds.size.width + 1.0;
    double minY = virtualBounds.origin.y - 1.0;
    double maxY = virtualBounds.origin.y + virtualBounds.size.height + 1.0;
    if (x < minX || x > maxX || y < minY || y > maxY) {
        Fail(@"Desktop coordinate is outside the current virtual display bounds; take a fresh desktop screenshot");
    }
    return CGPointMake(x, y);
}
static NSString *FrontmostWindowTitleForApp(NSRunningApplication *app) {
    if (!app) return @"";
    NSArray *infos = CFBridgingRelease(CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
        kCGNullWindowID));
    for (NSDictionary *info in infos) {
        if ([info[(__bridge NSString *)kCGWindowOwnerPID] intValue] != app.processIdentifier) continue;
        if ([info[(__bridge NSString *)kCGWindowLayer] integerValue] < 0) continue;
        NSString *name = info[(__bridge NSString *)kCGWindowName];
        if ([name isKindOfClass:NSString.class] && name.length > 0) return name;
    }
    return @"";
}
static void GuardDesktopIdentity(NSDictionary *args, NSRunningApplication *front) {
    id expectedRaw = args[@"app"];
    if (!expectedRaw || expectedRaw == (id)kCFNull) return;
    if (![expectedRaw isKindOfClass:NSDictionary.class]) {
        Fail(@"Desktop action app identity must be an object");
    }
    NSDictionary *expected = (NSDictionary *)expectedRaw;
    if (!front) {
        Fail(@"The foreground desktop application is unavailable; take a new desktop screenshot before sending input");
    }
    if (expected[@"pid"]) {
        pid_t expectedPid = (pid_t)Numeric(expected[@"pid"], 1, INT32_MAX);
        if (front.processIdentifier != expectedPid) {
            Fail(@"The foreground desktop application changed; take a new desktop screenshot before sending input");
        }
    }
    NSString *expectedBundle = [expected[@"bundleId"] isKindOfClass:NSString.class] ? expected[@"bundleId"] : @"";
    if (expectedBundle.length > 0 && front.bundleIdentifier.length > 0
        && ![front.bundleIdentifier.lowercaseString isEqualToString:expectedBundle.lowercaseString]) {
        Fail(@"The foreground desktop application changed; take a new desktop screenshot before sending input");
    }
    NSString *expectedPath = [expected[@"path"] isKindOfClass:NSString.class] ? expected[@"path"] : @"";
    if (expectedPath.length > 0) {
        NSString *actualPath = CanonicalPath(front.bundleURL.path ?: front.executableURL.path ?: @"");
        if (actualPath.length > 0 && ![actualPath isEqualToString:CanonicalPath(expectedPath)]) {
            Fail(@"The foreground desktop application changed; take a new desktop screenshot before sending input");
        }
    }
}
static BOOL IsHostOverlayTitle(NSString *title) {
    return [title isEqualToString:@"Klaus Computer Use"]
        || [title isEqualToString:@"Klaus Computer Use Cursor"]
        || [title isEqualToString:@"Klaus Computer Use Confirm"]
        || [title isEqualToString:@"Klaus Computer Use Diagnostics"]
        || [title isEqualToString:@"Klaus Computer Use Yield"]
        || [title isEqualToString:@"Klaus Permission Guide"]
        || [title isEqualToString:@"Klaus Permission Veil"]
        || [title isEqualToString:@"Klaus Permission Arrow"]
        || [title isEqualToString:@"Klaus Screen Guide"]
        || [title isEqualToString:@"Klaus Screen Companion"]
        || [title isEqualToString:@"Klaus Quick Input"]
        || [title isEqualToString:@"Klaus Desktop Canvas"]
        || [title isEqualToString:@"Klaus Companion Notes"]
        || [title isEqualToString:@"Klaus Pet"]
        || [title isEqualToString:@"Klaus Voice Chat"]
        || [title isEqualToString:@"Klaus Skill Recording"];
}

static pid_t HostPid(void) {
    static pid_t CachedHostPid = 0;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        NSString *raw = NSProcessInfo.processInfo.environment[@"KLAUS_HOST_PID"];
        long parsed = raw.length ? strtol(raw.UTF8String, NULL, 10) : 0;
        CachedHostPid = (parsed > 0 && parsed <= INT_MAX) ? (pid_t)parsed : 0;
    });
    return CachedHostPid > 0 ? CachedHostPid : Parent;
}

static NSObject *ExcludedWindowIdsLock(void) {
    static NSObject *Lock = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ Lock = [NSObject new]; });
    return Lock;
}

static NSMutableSet<NSNumber *> *ExcludedWindowIdsStore(void) {
    static NSMutableSet<NSNumber *> *Store = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ Store = [NSMutableSet set]; });
    return Store;
}

static NSSet<NSNumber *> *CopyExcludedWindowIds(void) {
    @synchronized(ExcludedWindowIdsLock()) {
        return [ExcludedWindowIdsStore() copy];
    }
}

static NSString *SortedWindowIdSignature(NSArray<SCWindow *> *windows) {
    if (!windows.count) return @"";
    NSMutableArray<NSNumber *> *ids = [NSMutableArray arrayWithCapacity:windows.count];
    for (SCWindow *win in windows) {
        [ids addObject:@(win.windowID)];
    }
    [ids sortUsingSelector:@selector(compare:)];
    return [ids componentsJoinedByString:@","];
}

static BOOL ShouldExcludeSCWindow(SCWindow *win, BOOL excludeHostUi, NSSet<NSNumber *> *explicitIds, BOOL *outIsPrivacy) {
    if (outIsPrivacy) *outIsPrivacy = NO;
    pid_t selfPid = getpid();
    pid_t hostPid = HostPid();
    pid_t ownerPid = win.owningApplication ? win.owningApplication.processID : 0;
    NSString *title = win.title ?: @"";
    if (excludeHostUi) {
        if (ownerPid == selfPid) return YES;
        if (win.windowID != kCGNullWindowID && [explicitIds containsObject:@(win.windowID)]) return YES;
        if ((ownerPid == Parent || ownerPid == hostPid) && IsHostOverlayTitle(title)) return YES;
    }
    NSString *bundleId = win.owningApplication.bundleIdentifier ?: @"";
    NSString *appName = win.owningApplication.applicationName ?: @"";
    if (IsPrivacyProtectedBundleId(bundleId)
        || IsPrivacyProtectedBundleId(appName)
        || IsPrivateBrowsingTitleForBundle(title, bundleId)) {
        if (outIsPrivacy) *outIsPrivacy = YES;
        return YES;
    }
    return NO;
}

// Exclude the owner as well as the initial window list. A reply can appear
// between filter refreshes. Exceptions owned by an excluded app re-include
// its windows, so only pass exceptions belonging to other applications.
static SCContentFilter *LiveDisplayFilter(SCDisplay *display, SCShareableContent *content,
                                          NSArray<SCWindow *> *excluded) API_AVAILABLE(macos(12.3)) {
    for (SCRunningApplication *app in content.applications) {
        if (app.processID != getpid()) continue;
        NSMutableArray<SCWindow *> *others = [NSMutableArray array];
        for (SCWindow *window in excluded) {
            if (window.owningApplication.processID != app.processID) [others addObject:window];
        }
        return [[SCContentFilter alloc] initWithDisplay:display excludingApplications:@[app] exceptingWindows:others];
    }
    return [[SCContentFilter alloc] initWithDisplay:display excludingWindows:excluded];
}

static BOOL IsSystemChromeBundleId(NSString *bundleId, NSString *ownerName) {
    NSString *b = bundleId.lowercaseString ?: @"";
    NSString *o = ownerName.lowercaseString ?: @"";
    if ([o isEqualToString:@"window server"]) return YES;
    static NSSet<NSString *> *chrome = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        chrome = [NSSet setWithArray:@[
            @"com.apple.dock",
            @"com.apple.windowmanager",
            @"com.apple.controlcenter",
            @"com.apple.notificationcenterui",
            @"com.apple.spotlight",
            @"com.apple.screencaptureui",
        ]];
    });
    return [chrome containsObject:b];
}

static void SubtractRectFromRects(NSMutableArray<NSValue *> *pieces, CGRect occluder) {
    if (CGRectIsEmpty(occluder) || pieces.count == 0) return;
    NSMutableArray<NSValue *> *next = [NSMutableArray arrayWithCapacity:pieces.count + 4];
    const CGFloat minPiece = 2.0;
    for (NSValue *val in pieces) {
        CGRect r = NSRectToCGRect(val.rectValue);
        CGRect hit = CGRectIntersection(r, occluder);
        if (CGRectIsEmpty(hit) || hit.size.width < 1.0 || hit.size.height < 1.0) {
            [next addObject:val];
            continue;
        }
        CGFloat rMinX = CGRectGetMinX(r), rMaxX = CGRectGetMaxX(r);
        CGFloat rMinY = CGRectGetMinY(r), rMaxY = CGRectGetMaxY(r);
        CGFloat hMinX = CGRectGetMinX(hit), hMaxX = CGRectGetMaxX(hit);
        CGFloat hMinY = CGRectGetMinY(hit), hMaxY = CGRectGetMaxY(hit);
        // Top strip
        if (hMinY - rMinY >= minPiece) {
            [next addObject:[NSValue valueWithRect:NSRectFromCGRect(CGRectMake(rMinX, rMinY, rMaxX - rMinX, hMinY - rMinY))]];
        }
        // Bottom strip
        if (rMaxY - hMaxY >= minPiece) {
            [next addObject:[NSValue valueWithRect:NSRectFromCGRect(CGRectMake(rMinX, hMaxY, rMaxX - rMinX, rMaxY - hMaxY))]];
        }
        // Middle left strip
        if (hMinX - rMinX >= minPiece && (hMaxY - hMinY) >= minPiece) {
            [next addObject:[NSValue valueWithRect:NSRectFromCGRect(CGRectMake(rMinX, hMinY, hMinX - rMinX, hMaxY - hMinY))]];
        }
        // Middle right strip
        if (rMaxX - hMaxX >= minPiece && (hMaxY - hMinY) >= minPiece) {
            [next addObject:[NSValue valueWithRect:NSRectFromCGRect(CGRectMake(hMaxX, hMinY, rMaxX - hMaxX, hMaxY - hMinY))]];
        }
    }
    if (next.count > 64) {
        CGRect merged = CGRectNull;
        for (NSValue *val in next) {
            CGRect r = NSRectToCGRect(val.rectValue);
            merged = CGRectIsNull(merged) ? r : CGRectUnion(merged, r);
        }
        [pieces removeAllObjects];
        if (!CGRectIsNull(merged) && !CGRectIsEmpty(merged)) {
            [pieces addObject:[NSValue valueWithRect:NSRectFromCGRect(merged)]];
        }
        return;
    }
    [pieces setArray:next];
}

// Compute z-order-visible privacy redaction sub-rectangles from an ordered front-to-back window list.
// Buried protected windows completely covered behind front normal app windows yield 0 rects so
// foreground applications (such as System Settings or Maps) are never blacked out.
static NSMutableArray<NSValue *> *EvaluatePrivacyRedactionWindowList(
    NSArray<NSDictionary *> *orderedWindows,
    pid_t excludePidA,
    pid_t excludePidB,
    NSUInteger *outProtectedWindowCount
) {
    NSMutableArray<NSValue *> *outRects = [NSMutableArray array];
    NSMutableArray<NSValue *> *frontNormalOccluders = [NSMutableArray array];
    NSSet<NSNumber *> *explicitExcludedIds = CopyExcludedWindowIds();
    NSUInteger visibleProtectedWindows = 0;
    for (NSDictionary *row in orderedWindows) {
        NSInteger layer = [row[@"layer"] integerValue];
        if (layer < 0) continue;
        double alpha = [row[@"alpha"] isKindOfClass:NSNumber.class] ? [row[@"alpha"] doubleValue] : 1.0;
        if (alpha <= 0.01) continue;
        CGRect frame = NSRectToCGRect([row[@"frame"] rectValue]);
        if (CGRectIsEmpty(frame) || frame.size.width < 20.0 || frame.size.height < 20.0) continue;
        pid_t ownerPid = (pid_t)[row[@"ownerPid"] intValue];
        uint32_t wid = [row[@"windowId"] isKindOfClass:NSNumber.class] ? [row[@"windowId"] unsignedIntValue] : 0;
        NSString *bundleId = [row[@"bundleId"] isKindOfClass:NSString.class] ? row[@"bundleId"] : @"";
        NSString *ownerName = [row[@"ownerName"] isKindOfClass:NSString.class] ? row[@"ownerName"] : @"";
        NSString *title = [row[@"title"] isKindOfClass:NSString.class] ? row[@"title"] : @"";

        // Helper's own overlay panels (excludePidA) and host floating overlay windows
        // (matching IsHostOverlayTitle or explicitExcludedIds) are never foreground occluders;
        // normal host app windows (e.g. Klaus main window under HostPid) remain occluders so
        // buried background terminals never paint black boxes over the main window (D1-FIX-02).
        BOOL isHostOverlay = (ownerPid > 0 && ownerPid == excludePidA)
            || (wid > 0 && [explicitExcludedIds containsObject:@(wid)])
            || (ownerPid > 0 && ownerPid == excludePidB && IsHostOverlayTitle(title));
        BOOL isProtected = !isHostOverlay
            && (IsPrivacyProtectedBundleId(bundleId)
                || IsPrivacyProtectedBundleId(ownerName)
                || IsPrivateBrowsingTitleForBundle(title, bundleId));
        if (isProtected) {
            NSMutableArray<NSValue *> *visiblePieces = [NSMutableArray arrayWithObject:[NSValue valueWithRect:NSRectFromCGRect(frame)]];
            if (layer == 0) {
                for (NSValue *occVal in frontNormalOccluders) {
                    SubtractRectFromRects(visiblePieces, NSRectToCGRect(occVal.rectValue));
                    if (visiblePieces.count == 0) break;
                }
            }
            if (visiblePieces.count > 0) {
                [outRects addObjectsFromArray:visiblePieces];
                visibleProtectedWindows += 1;
            }
        }
        // Track opaque frontmost standard-layer app windows as occluders for lower z-order windows.
        if (layer == 0 && alpha >= 0.99 && frame.size.width >= 40.0 && frame.size.height >= 40.0
            && !isHostOverlay
            && (ownerPid == 0 || ownerPid != excludePidA)
            && bundleId.length > 0
            && !IsSystemChromeBundleId(bundleId, ownerName)) {
            [frontNormalOccluders addObject:[NSValue valueWithRect:NSRectFromCGRect(frame)]];
        }
    }
    if (outProtectedWindowCount) *outProtectedWindowCount = visibleProtectedWindows;
    return outRects;
}

static NSMutableArray<NSValue *> *CollectVisiblePrivacyRedactionRectsFromInfos(
    NSArray *liveWindowInfos,
    NSDictionary<NSNumber *, NSString *> *bundleByPid,
    pid_t excludePidA,
    pid_t excludePidB,
    NSUInteger *outProtectedWindowCount
) {
    NSMutableArray<NSDictionary *> *ordered = [NSMutableArray arrayWithCapacity:liveWindowInfos.count];
    for (NSDictionary *info in liveWindowInfos) {
        NSInteger layer = [info[(__bridge NSString *)kCGWindowLayer] integerValue];
        if (layer < 0) continue;
        CGRect frame = CGRectZero;
        if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)info[(__bridge NSString *)kCGWindowBounds], &frame)) continue;
        if (CGRectIsEmpty(frame) || frame.size.width < 20.0 || frame.size.height < 20.0) continue;
        pid_t ownerPid = (pid_t)[info[(__bridge NSString *)kCGWindowOwnerPID] intValue];
        CGWindowID wid = [info[(__bridge NSString *)kCGWindowNumber] unsignedIntValue];
        NSNumber *alphaNum = info[(__bridge NSString *)kCGWindowAlpha];
        double alpha = [alphaNum isKindOfClass:NSNumber.class] ? alphaNum.doubleValue : 1.0;
        NSString *bundleId = bundleByPid[@(ownerPid)] ?: @"";
        NSString *ownerName = Text(info[(__bridge NSString *)kCGWindowOwnerName]);
        NSString *title = Text(info[(__bridge NSString *)kCGWindowName]);
        [ordered addObject:@{
            @"layer": @(layer),
            @"alpha": @(alpha),
            @"ownerPid": @(ownerPid),
            @"windowId": @(wid),
            @"bundleId": bundleId,
            @"ownerName": ownerName,
            @"title": title,
            @"frame": [NSValue valueWithRect:NSRectFromCGRect(frame)],
        }];
    }
    return EvaluatePrivacyRedactionWindowList(ordered, excludePidA, excludePidB, outProtectedWindowCount);
}

static NSDictionary *EvaluatePrivacyRedactionRpc(NSDictionary *args) {
    NSArray *rawWindows = [args[@"windows"] isKindOfClass:NSArray.class] ? args[@"windows"] : @[];
    NSMutableArray<NSDictionary *> *ordered = [NSMutableArray arrayWithCapacity:rawWindows.count];
    for (id item in rawWindows) {
        if (![item isKindOfClass:NSDictionary.class]) continue;
        NSDictionary *d = (NSDictionary *)item;
        NSDictionary *b = [d[@"bounds"] isKindOfClass:NSDictionary.class] ? d[@"bounds"] : d;
        CGRect frame = CGRectMake(
            [b[@"x"] isKindOfClass:NSNumber.class] ? [b[@"x"] doubleValue] : 0.0,
            [b[@"y"] isKindOfClass:NSNumber.class] ? [b[@"y"] doubleValue] : 0.0,
            [b[@"width"] isKindOfClass:NSNumber.class] ? [b[@"width"] doubleValue] : 0.0,
            [b[@"height"] isKindOfClass:NSNumber.class] ? [b[@"height"] doubleValue] : 0.0
        );
        [ordered addObject:@{
            @"layer": [d[@"layer"] isKindOfClass:NSNumber.class] ? d[@"layer"] : @0,
            @"alpha": [d[@"alpha"] isKindOfClass:NSNumber.class] ? d[@"alpha"] : @1.0,
            @"ownerPid": [d[@"ownerPid"] isKindOfClass:NSNumber.class] ? d[@"ownerPid"] : @0,
            @"windowId": [d[@"windowId"] isKindOfClass:NSNumber.class] ? d[@"windowId"] : @0,
            @"bundleId": [d[@"bundleId"] isKindOfClass:NSString.class] ? d[@"bundleId"] : @"",
            @"ownerName": [d[@"ownerName"] isKindOfClass:NSString.class] ? d[@"ownerName"] : @"",
            @"title": [d[@"title"] isKindOfClass:NSString.class] ? d[@"title"] : @"",
            @"frame": [NSValue valueWithRect:NSRectFromCGRect(frame)],
        }];
    }
    NSUInteger protectedCount = 0;
    NSMutableArray<NSValue *> *rects = EvaluatePrivacyRedactionWindowList(ordered, getpid(), HostPid(), &protectedCount);
    NSMutableArray<NSDictionary *> *outRects = [NSMutableArray arrayWithCapacity:rects.count];
    for (NSValue *val in rects) {
        CGRect r = NSRectToCGRect(val.rectValue);
        [outRects addObject:@{@"x": @(r.origin.x), @"y": @(r.origin.y), @"width": @(r.size.width), @"height": @(r.size.height)}];
    }
    return @{
        @"protectedWindowCount": @(protectedCount),
        @"rects": outRects,
    };
}
static NSData *ComputeLumaGridRawBGRA(const uint8_t *base, size_t width, size_t height, size_t bytesPerRow) {
    if (!base || width == 0 || height == 0 || bytesPerRow < width * 4) return nil;
    uint8_t grid[32 * 18];
    for (size_t gy = 0; gy < 18; gy++) {
        size_t y0 = (gy * height) / 18;
        size_t y1 = ((gy + 1) * height) / 18;
        if (y1 <= y0) y1 = y0 + 1 <= height ? y0 + 1 : height;
        size_t stepY = (y1 - y0) > 8 ? (y1 - y0) / 8 : 1;
        for (size_t gx = 0; gx < 32; gx++) {
            size_t x0 = (gx * width) / 32;
            size_t x1 = ((gx + 1) * width) / 32;
            if (x1 <= x0) x1 = x0 + 1 <= width ? x0 + 1 : width;
            size_t stepX = (x1 - x0) > 8 ? (x1 - x0) / 8 : 1;
            uint64_t sum = 0;
            uint64_t count = 0;
            for (size_t y = y0; y < y1; y += stepY) {
                const uint8_t *row = base + y * bytesPerRow;
                for (size_t x = x0; x < x1; x += stepX) {
                    const uint8_t *px = row + x * 4;
                    sum += (uint64_t)((77u * px[2] + 150u * px[1] + 29u * px[0]) >> 8);
                    count++;
                }
            }
            grid[gy * 32 + gx] = count > 0 ? (uint8_t)(sum / count) : 0;
        }
    }
    return [NSData dataWithBytes:grid length:sizeof(grid)];
}
static NSDictionary *Identity(NSRunningApplication *app, NSString *input) {
    NSMutableDictionary *result = [@{@"input": input, @"name": app.localizedName ?: @"Application", @"path": CanonicalPath(app.bundleURL.path ?: app.executableURL.path ?: @""),
        @"pid": @(app.processIdentifier)} mutableCopy];
    if (app.bundleIdentifier.length) result[@"bundleId"] = app.bundleIdentifier; return result;
}
static NSDictionary *SelectApplication(NSArray<NSDictionary *> *candidates, NSString *input, pid_t foreground) {
    BOOL path = input.isAbsolutePath; NSString *canonical = path ? CanonicalPath(input) : @"", *token = input.lowercaseString;
    NSMutableArray<NSDictionary *> *matches = [NSMutableArray array];
    for (NSDictionary *candidate in candidates) {
        BOOL match = path ? [Text(candidate[@"path"]) isEqualToString:canonical]
            : ([Text(candidate[@"bundleId"]).lowercaseString isEqualToString:token] || [Text(candidate[@"name"]).lowercaseString isEqualToString:token]);
        if (match) [matches addObject:candidate];
    }
    if (!path && matches.count > 1) {
        NSArray *topLevel = [matches filteredArrayUsingPredicate:[NSPredicate predicateWithBlock:^BOOL(NSDictionary *candidate, NSDictionary *bindings) {
            (void)bindings; NSString *candidatePath = Text(candidate[@"path"]);
            return [candidatePath hasSuffix:@".app"] && ![candidatePath containsString:@".app/Contents/"];
        }]];
        if (topLevel.count) matches = [topLevel mutableCopy];
    }
    if (matches.count == 1) return matches.firstObject;
    if (matches.count > 1) {
        // Several running instances can share one installation. Its foreground
        // instance is unambiguous; an identically named different installation is not.
        NSSet *paths = [NSSet setWithArray:[matches valueForKey:@"path"]];
        if (paths.count == 1) for (NSDictionary *candidate in matches) if ([candidate[@"pid"] intValue] == foreground) return candidate;
        if (paths.count == 1) {
            NSPredicate *visible = [NSPredicate predicateWithBlock:^BOOL(NSDictionary *candidate, NSDictionary *bindings) { (void)bindings; return [candidate[@"windowCount"] unsignedIntegerValue] > 0; }];
            NSArray *windowed = [matches filteredArrayUsingPredicate:visible]; if (windowed.count == 1) return windowed.firstObject;
            NSPredicate *regular = [NSPredicate predicateWithBlock:^BOOL(NSDictionary *candidate, NSDictionary *bindings) { (void)bindings; return [candidate[@"regular"] boolValue]; }];
            NSArray *ui = [matches filteredArrayUsingPredicate:regular]; if (ui.count == 1 && !windowed.count) return ui.firstObject;
        }
        NSMutableArray *details = [NSMutableArray array];
        for (NSDictionary *candidate in matches) [details addObject:[NSString stringWithFormat:@"%@ (pid %@)", candidate[@"path"], candidate[@"pid"]]];
        Fail([NSString stringWithFormat:@"Application identity is ambiguous: %@. Use its exact application path and bring the intended instance to the foreground.", [details componentsJoinedByString:@", "]]);
    }
    return nil;
}
typedef struct {
    uint32_t highLongOfPSN;
    uint32_t lowLongOfPSN;
} KlausProcessSerialNumber;

typedef enum {
    KlausWindowSpaceUnknown = 0,
    KlausWindowSpaceActive = 1,
    KlausWindowSpaceOther = 2,
    KlausWindowSpaceUnordered = 3,
} KlausWindowSpaceState;

typedef uint32_t (*KlausMainConnectionIDFunction)(void);
typedef CFArrayRef (*KlausCopySpacesForWindowsFunction)(uint32_t cid, int selector, CFArrayRef windowIds);
typedef CFArrayRef (*KlausCopyManagedDisplaySpacesFunction)(uint32_t cid);
typedef CFStringRef (*KlausCopyManagedDisplayForWindowFunction)(uint32_t cid, uint32_t windowId);
typedef uint64_t (*KlausManagedDisplayGetCurrentSpaceFunction)(uint32_t cid, CFStringRef display);
typedef CGError (*KlausWindowIsOrderedInFunction)(uint32_t cid, uint32_t windowId, uint8_t *orderedIn);
typedef CGError (*KlausGetWindowOwnerFunction)(uint32_t cid, uint32_t windowId, uint32_t *ownerCid);
typedef CGError (*KlausGetConnectionPSNFunction)(uint32_t cid, KlausProcessSerialNumber *psn);
typedef CGError (*KlausSetFrontProcessWithOptionsFunction)(const KlausProcessSerialNumber *psn, uint32_t windowId, uint32_t mode);
typedef CGError (*KlausPostEventRecordToFunction)(const KlausProcessSerialNumber *psn, uint8_t *bytes);
typedef OSStatus (*KlausGetProcessForPIDFunction)(pid_t pid, KlausProcessSerialNumber *psn);
typedef OSStatus (*KlausGetProcessPIDFunction)(const KlausProcessSerialNumber *psn, pid_t *pid);

typedef struct {
    void *handle;
    KlausMainConnectionIDFunction mainConnectionId;
    KlausCopySpacesForWindowsFunction copySpacesForWindows;
    KlausCopyManagedDisplaySpacesFunction copyManagedDisplaySpaces;
    KlausCopyManagedDisplayForWindowFunction copyManagedDisplayForWindow;
    KlausManagedDisplayGetCurrentSpaceFunction managedDisplayGetCurrentSpace;
    KlausWindowIsOrderedInFunction windowIsOrderedIn;
    KlausGetWindowOwnerFunction getWindowOwner;
    KlausGetConnectionPSNFunction getConnectionPsn;
    KlausSetFrontProcessWithOptionsFunction setFrontProcessWithOptions;
    KlausPostEventRecordToFunction postEventRecordTo;
    KlausGetProcessForPIDFunction getProcessForPid;
    KlausGetProcessPIDFunction getProcessPid;
} KlausSkyLightSymbols;

static BOOL PrivateSpiDisabled(void) {
    return [NSProcessInfo.processInfo.environment[@"KLAUS_COMPUTER_USE_DISABLE_PRIVATE_SPI"] isEqualToString:@"1"];
}
static BOOL SpaceSwitchDisabled(void) {
    return PrivateSpiDisabled() || [NSProcessInfo.processInfo.environment[@"KLAUS_COMPUTER_USE_DISABLE_SPACE_SWITCH"] isEqualToString:@"1"];
}
static void *ResolveDynamicSymbol(void *handle, const char *primary, const char *fallback) {
    void *symbol = (handle && primary) ? dlsym(handle, primary) : NULL;
    if (!symbol && handle && fallback) symbol = dlsym(handle, fallback);
    if (!symbol && primary) symbol = dlsym(RTLD_DEFAULT, primary);
    if (!symbol && fallback) symbol = dlsym(RTLD_DEFAULT, fallback);
    return symbol;
}
static const KlausSkyLightSymbols *LoadSkyLightSymbols(void) {
    static KlausSkyLightSymbols symbols;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        memset(&symbols, 0, sizeof(symbols));
        void *handle = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY | RTLD_LOCAL);
        symbols.handle = handle;
        symbols.mainConnectionId = (KlausMainConnectionIDFunction)ResolveDynamicSymbol(handle, "SLSMainConnectionID", "CGSMainConnectionID");
        symbols.copySpacesForWindows = (KlausCopySpacesForWindowsFunction)ResolveDynamicSymbol(handle, "SLSCopySpacesForWindows", "CGSCopySpacesForWindows");
        symbols.copyManagedDisplaySpaces = (KlausCopyManagedDisplaySpacesFunction)ResolveDynamicSymbol(handle, "SLSCopyManagedDisplaySpaces", "CGSCopyManagedDisplaySpaces");
        symbols.copyManagedDisplayForWindow = (KlausCopyManagedDisplayForWindowFunction)ResolveDynamicSymbol(handle, "SLSCopyManagedDisplayForWindow", "CGSCopyManagedDisplayForWindow");
        symbols.managedDisplayGetCurrentSpace = (KlausManagedDisplayGetCurrentSpaceFunction)ResolveDynamicSymbol(handle, "SLSManagedDisplayGetCurrentSpace", "CGSManagedDisplayGetCurrentSpace");
        symbols.windowIsOrderedIn = (KlausWindowIsOrderedInFunction)ResolveDynamicSymbol(handle, "SLSWindowIsOrderedIn", "CGSWindowIsOrderedIn");
        symbols.getWindowOwner = (KlausGetWindowOwnerFunction)ResolveDynamicSymbol(handle, "SLSGetWindowOwner", "CGSGetWindowOwner");
        symbols.getConnectionPsn = (KlausGetConnectionPSNFunction)ResolveDynamicSymbol(handle, "SLSGetConnectionPSN", "CGSGetConnectionPSN");
        symbols.setFrontProcessWithOptions = (KlausSetFrontProcessWithOptionsFunction)ResolveDynamicSymbol(handle, "_SLPSSetFrontProcessWithOptions", "SLPSSetFrontProcessWithOptions");
        symbols.postEventRecordTo = (KlausPostEventRecordToFunction)ResolveDynamicSymbol(handle, "SLPSPostEventRecordTo", "_SLPSPostEventRecordTo");
        symbols.getProcessForPid = (KlausGetProcessForPIDFunction)ResolveDynamicSymbol(NULL, "GetProcessForPID", NULL);
        symbols.getProcessPid = (KlausGetProcessPIDFunction)ResolveDynamicSymbol(NULL, "GetProcessPID", NULL);
    });
    return &symbols;
}
static const KlausSkyLightSymbols *ActiveSkyLight(void) {
    return PrivateSpiDisabled() ? NULL : LoadSkyLightSymbols();
}
static NSSet<NSNumber *> *ActiveSpaceIds(const KlausSkyLightSymbols *sl) {
    if (!sl || !sl->mainConnectionId || !sl->copyManagedDisplaySpaces) return nil;
    uint32_t cid = sl->mainConnectionId();
    if (!cid) return nil;
    CFArrayRef raw = sl->copyManagedDisplaySpaces(cid);
    if (!raw) return nil;
    NSArray *displays = CFBridgingRelease(raw);
    if (![displays isKindOfClass:NSArray.class]) return nil;
    NSMutableSet<NSNumber *> *active = [NSMutableSet set];
    for (id entry in displays) {
        if (![entry isKindOfClass:NSDictionary.class]) continue;
        NSDictionary *display = entry;
        id spaceId = Dict(display[@"Current Space"])[@"ManagedSpaceID"];
        if ([spaceId isKindOfClass:NSNumber.class] && [spaceId unsignedLongLongValue] > 0) {
            [active addObject:spaceId];
        } else if (sl->managedDisplayGetCurrentSpace) {
            NSString *identifier = Text(display[@"Display Identifier"]);
            if (identifier.length) {
                uint64_t current = sl->managedDisplayGetCurrentSpace(cid, (__bridge CFStringRef)identifier);
                if (current > 0) [active addObject:@(current)];
            }
        }
    }
    return active.count ? active : nil;
}
static KlausWindowSpaceState QueryWindowSpaceState(const KlausSkyLightSymbols *sl, NSSet<NSNumber *> *activeSpaces, CGWindowID windowId) {
    if (!sl || !sl->mainConnectionId || !sl->copySpacesForWindows || !activeSpaces.count || windowId == kCGNullWindowID) return KlausWindowSpaceUnknown;
    uint32_t cid = sl->mainConnectionId();
    if (!cid) return KlausWindowSpaceUnknown;
    if (sl->windowIsOrderedIn) {
        uint8_t orderedIn = 0;
        if (sl->windowIsOrderedIn(cid, windowId, &orderedIn) == kCGErrorSuccess && !orderedIn) return KlausWindowSpaceUnordered;
    }
    CFArrayRef raw = sl->copySpacesForWindows(cid, 0x7, (__bridge CFArrayRef)@[@(windowId)]);
    if (!raw) return KlausWindowSpaceUnknown;
    NSArray *spaces = CFBridgingRelease(raw);
    if (![spaces isKindOfClass:NSArray.class] || !spaces.count) return KlausWindowSpaceUnordered;
    for (id item in spaces) if ([item isKindOfClass:NSNumber.class] && [activeSpaces containsObject:item]) return KlausWindowSpaceActive;
    return KlausWindowSpaceOther;
}
static CGRect WindowServerBounds(NSDictionary *info) {
    CGRect bounds;
    return info && CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)info[(__bridge NSString *)kCGWindowBounds], &bounds) ? bounds : CGRectZero;
}
static NSDictionary *WindowInfoById(NSArray<NSDictionary *> *infos, CGWindowID windowId) {
    if (windowId == kCGNullWindowID) return nil;
    for (NSDictionary *info in infos) if ([info[(__bridge NSString *)kCGWindowNumber] unsignedIntValue] == windowId) return info;
    return nil;
}

static NSDictionary *BundleIdentity(NSString *input, NSURL *url) {
    NSBundle *bundle = url ? [NSBundle bundleWithURL:url] : nil;
    if (!bundle || ![bundle.bundleURL.pathExtension.lowercaseString isEqualToString:@"app"] || !bundle.executableURL) Fail(@"Application was not found");
    NSMutableDictionary *result = [@{@"input": input, @"name": Clean(bundle.infoDictionary[@"CFBundleDisplayName"] ?: bundle.infoDictionary[@"CFBundleName"] ?: url.lastPathComponent),
        @"path": CanonicalPath(url.path)} mutableCopy];
    if (bundle.bundleIdentifier.length) result[@"bundleId"] = bundle.bundleIdentifier; return result;
}

static NSDictionary *Resolve(NSString *input) {
    if (!input.length || input.length > 4096) Fail(@"An application name or path is required");
    NSString *path = input.isAbsolutePath ? CanonicalPath(input) : nil;
    NSString *token = input.lowercaseString;
    NSArray<NSRunningApplication *> *running = NSWorkspace.sharedWorkspace.runningApplications;
    if (path && [path.pathExtension.lowercaseString isEqualToString:@"app"]) {
        NSDictionary *bundle = BundleIdentity(input, [NSURL fileURLWithPath:path]);
        NSString *identifier = Text(bundle[@"bundleId"]);
        if (identifier.length) {
            running = [NSRunningApplication runningApplicationsWithBundleIdentifier:identifier];
            if (!running.count) return bundle;
        }
    }
    // Window visibility only breaks ties between matching running instances.
    NSMutableArray<NSRunningApplication *> *matches = [NSMutableArray array];
    for (NSRunningApplication *app in running) {
        if (path ? [CanonicalPath(app.bundleURL.path ?: app.executableURL.path) isEqualToString:path]
                 : ([app.bundleIdentifier.lowercaseString isEqualToString:token] ||
                    [(app.localizedName ?: @"Application").lowercaseString isEqualToString:token])) {
            [matches addObject:app];
        }
    }
    if (matches.count == 1) return Identity(matches.firstObject, input);
    NSMutableArray *candidates = [NSMutableArray array];
    NSArray *windows = matches.count ? CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID)) : nil;
    const KlausSkyLightSymbols *sl = ActiveSkyLight();
    NSSet<NSNumber *> *activeSpaces = matches.count ? ActiveSpaceIds(sl) : nil;
    NSArray *allWindows = activeSpaces ? CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionAll | kCGWindowListExcludeDesktopElements, kCGNullWindowID)) : nil;
    for (NSRunningApplication *app in matches) {
        NSMutableDictionary *candidate = [Identity(app, input) mutableCopy]; NSUInteger count = 0;
        for (NSDictionary *window in windows) if ([window[(__bridge NSString *)kCGWindowOwnerPID] intValue] == app.processIdentifier) count++;
        if (!count && allWindows) {
            for (NSDictionary *window in allWindows) {
                if ([window[(__bridge NSString *)kCGWindowOwnerPID] intValue] != app.processIdentifier || [window[(__bridge NSString *)kCGWindowLayer] intValue] != 0) continue;
                CGRect frame = WindowServerBounds(window);
                CGWindowID wid = [window[(__bridge NSString *)kCGWindowNumber] unsignedIntValue];
                if (frame.size.width >= 60 && frame.size.height >= 40 && QueryWindowSpaceState(sl, activeSpaces, wid) == KlausWindowSpaceOther) count++;
            }
        }
        candidate[@"windowCount"] = @(count); candidate[@"regular"] = (app.activationPolicy == NSApplicationActivationPolicyRegular) ? @YES : @NO;
        [candidates addObject:candidate];
    }
    NSDictionary *selected = SelectApplication(candidates, input, NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier);
    if (selected) return selected;
    NSURL *url = nil;
    if (input.isAbsolutePath) url = [NSURL fileURLWithPath:CanonicalPath(input)];
    else if ([input containsString:@"."]) url = [NSWorkspace.sharedWorkspace URLForApplicationWithBundleIdentifier:input];
    if (!url) {
        for (NSString *directory in @[@"/Applications", @"/System/Applications", @"/System/Applications/Utilities", [NSHomeDirectory() stringByAppendingPathComponent:@"Applications"]]) {
            NSString *name = [input.pathExtension.lowercaseString isEqualToString:@"app"] ? input : [input stringByAppendingString:@".app"];
            NSString *candidate = [directory stringByAppendingPathComponent:name];
            if ([NSFileManager.defaultManager fileExistsAtPath:candidate]) { if (url) Fail(@"Application name is ambiguous; use its full path"); url = [NSURL fileURLWithPath:candidate]; }
        }
    }
    return BundleIdentity(input, url);
}
static NSRunningApplication *VerifiedApplication(NSDictionary *identity) {
    pid_t pid = (pid_t)Numeric(identity[@"pid"], 1, INT32_MAX); NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
    if (!app || app.terminated || ![CanonicalPath(app.bundleURL.path ?: app.executableURL.path ?: @"") isEqualToString:CanonicalPath(Text(identity[@"path"]))]
        || (Text(identity[@"bundleId"]).length && ![app.bundleIdentifier isEqualToString:identity[@"bundleId"]])) {
        if ([NSProcessInfo.processInfo.environment[@"KLAUS_COMPUTER_USE_DIAGNOSTICS"] isEqualToString:@"1"]) {
            NSDictionary *event = @{@"event": @"application-verification", @"pid": @(pid), @"present": (app != nil ? @YES : @NO), @"terminated": (app.terminated ? @YES : @NO), @"expectedPath": Text(identity[@"path"]), @"actualPath": app.bundleURL.path ?: app.executableURL.path ?: @"", @"expectedBundleId": Text(identity[@"bundleId"]), @"actualBundleId": app.bundleIdentifier ?: @""};
            NSData *data = [NSJSONSerialization dataWithJSONObject:event options:0 error:nil];
            if (data) fprintf(stderr, "%s\n", [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding].UTF8String);
        }
        Fail(@"Approved application identity changed; read fresh app state");
    }
    return app;
}
static BOOL RunningSessionLoop = NO;
static double CachedPermAxOkAt = 0;
static double CachedPermScreenOkAt = 0;
static void Permissions(BOOL screenshot) {
    double now = CFAbsoluteTimeGetCurrent();
    if (!RunningSessionLoop || CachedPermAxOkAt <= 0 || (now - CachedPermAxOkAt) >= 1.0) {
        if (!AXIsProcessTrusted()) {
            CachedPermAxOkAt = 0;
            Fail(@"Accessibility permission is required. Enable Klaus in System Settings > Privacy & Security > Accessibility");
        }
        CachedPermAxOkAt = now;
    }
    if (screenshot && (!RunningSessionLoop || CachedPermScreenOkAt <= 0 || (now - CachedPermScreenOkAt) >= 1.0)) {
        if (!CGPreflightScreenCaptureAccess()) {
            CachedPermScreenOkAt = 0;
            Fail(@"Screen Recording permission is required. Enable Klaus in System Settings > Privacy & Security > Screen Recording");
        }
        CachedPermScreenOkAt = now;
    }
}
static double SecondsSinceDiscretePhysicalInput(void) {
    const CGEventType types[] = {kCGEventLeftMouseDown, kCGEventRightMouseDown, kCGEventOtherMouseDown, kCGEventKeyDown};
    double idle = INFINITY;
    for (NSUInteger i = 0; i < sizeof(types) / sizeof(types[0]); i++) idle = fmin(idle, CGEventSourceSecondsSinceLastEventType(kCGEventSourceStateHIDSystemState, types[i]));
    return isfinite(idle) ? idle : CGEventSourceSecondsSinceLastEventType(kCGEventSourceStateHIDSystemState, kCGAnyInputEventType);
}
static BOOL IsConfirmedActionGrace(NSDictionary *args) {
    if (![args[@"confirmedByUser"] boolValue]) return NO;
    if (![args[@"confirmedAtMs"] isKindOfClass:NSNumber.class]) return NO;
    double at = [args[@"confirmedAtMs"] doubleValue];
    return isfinite(at) && fabs(NowMs() - at) <= 3000.0;
}
static BOOL IsSteerFocusRestoreGrace(NSDictionary *args) {
    if (![args[@"restoreTargetFocus"] boolValue]) return NO;
    if (IsConfirmedActionGrace(args)) return YES;
    if (![args[@"steerAtMs"] isKindOfClass:NSNumber.class]) return NO;
    double at = [args[@"steerAtMs"] doubleValue];
    return isfinite(at) && fabs(NowMs() - at) <= 3000.0;
}
static void RestoreVerifiedAppFocus(NSRunningApplication *target) {
    if (!target || target.terminated) return;
    if (NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier == target.processIdentifier) return;
    [target activateWithOptions:NSApplicationActivateIgnoringOtherApps];
    WaitUntil(^BOOL {
        return NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier == target.processIdentifier;
    }, 0.5);
}
static NSString *FocusedSelectedTextForPid(pid_t pid) {
    if (pid <= 0 || !AXIsProcessTrusted()) return nil;
    AXUIElementRef appRef = AXUIElementCreateApplication(pid);
    if (!appRef) return nil;
    CFTypeRef focusedRef = NULL;
    NSString *selected = nil;
    if (AXUIElementCopyAttributeValue(appRef, kAXFocusedUIElementAttribute, &focusedRef) == kAXErrorSuccess && focusedRef) {
        if (CFGetTypeID(focusedRef) == AXUIElementGetTypeID()) {
            CFTypeRef textRef = NULL;
            if (AXUIElementCopyAttributeValue((AXUIElementRef)focusedRef, kAXSelectedTextAttribute, &textRef) == kAXErrorSuccess && textRef) {
                if (CFGetTypeID(textRef) == CFStringGetTypeID()) {
                    NSString *str = [(__bridge NSString *)textRef stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
                    if (str.length > 0) {
                        selected = str.length > 512 ? [str substringToIndex:512] : str;
                    }
                }
                CFRelease(textRef);
            }
        }
        CFRelease(focusedRef);
    }
    CFRelease(appRef);
    return selected;
}
static NSDictionary *SystemSettingsWindowBoundsInfo(void) {
    NSArray *infos = CFBridgingRelease(CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
        kCGNullWindowID));
    for (NSDictionary *info in infos) {
        if ([info[(__bridge NSString *)kCGWindowLayer] integerValue] != 0) continue;
        pid_t ownerPid = [info[(__bridge NSString *)kCGWindowOwnerPID] intValue];
        NSRunningApplication *app = ownerPid > 0 ? [NSRunningApplication runningApplicationWithProcessIdentifier:ownerPid] : nil;
        NSString *bundleId = app.bundleIdentifier ?: @"";
        NSString *ownerName = [info[(__bridge NSString *)kCGWindowOwnerName] isKindOfClass:NSString.class]
            ? info[(__bridge NSString *)kCGWindowOwnerName] : @"";
        BOOL isSettings = [bundleId isEqualToString:@"com.apple.systempreferences"]
            || [ownerName isEqualToString:@"System Settings"]
            || [ownerName isEqualToString:@"System Preferences"]
            || [ownerName isEqualToString:@"系统设置"];
        if (!isSettings) continue;
        CGRect frame = CGRectZero;
        if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)info[(__bridge NSString *)kCGWindowBounds], &frame)) continue;
        if (frame.size.width < 120 || frame.size.height < 120) continue;
        return @{
            @"found": @YES,
            @"pid": @(ownerPid),
            @"windowId": @([info[(__bridge NSString *)kCGWindowNumber] unsignedIntValue]),
            @"bounds": Rectangle(frame),
        };
    }
    return @{@"found": @NO};
}
static NSDictionary *ForegroundWindowInfo(void) {
    NSRunningApplication *front = NSWorkspace.sharedWorkspace.frontmostApplication;
    if (!front || front.processIdentifier <= 0) return @{};
    NSMutableDictionary *result = [@{@"pid": @(front.processIdentifier)} mutableCopy];
    if (front.bundleIdentifier.length) result[@"bundleId"] = front.bundleIdentifier;
    NSString *selectedText = FocusedSelectedTextForPid(front.processIdentifier);
    if (selectedText.length) result[@"selectedText"] = selectedText;
    NSArray *infos = CFBridgingRelease(CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
        kCGNullWindowID));
    for (NSDictionary *info in infos) {
        if ([info[(__bridge NSString *)kCGWindowOwnerPID] intValue] != front.processIdentifier) continue;
        if ([info[(__bridge NSString *)kCGWindowLayer] integerValue] != 0) continue;
        NSString *title = [info[(__bridge NSString *)kCGWindowName] isKindOfClass:NSString.class]
            ? info[(__bridge NSString *)kCGWindowName] : @"";
        if ((front.processIdentifier == Parent || front.processIdentifier == getpid()) && IsHostOverlayTitle(title)) continue;
        CGRect frame = CGRectZero;
        if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)info[(__bridge NSString *)kCGWindowBounds], &frame)) continue;
        if (frame.size.width < 20 || frame.size.height < 20) continue;
        CGWindowID wid = [info[(__bridge NSString *)kCGWindowNumber] unsignedIntValue];
        if (wid != kCGNullWindowID) result[@"windowId"] = @(wid);
        result[@"bounds"] = Rectangle(frame);
        break;
    }
    return result;
}
static BOOL GuardInteraction(NSDictionary *args) {
    BOOL unlocked = KlausEnsureUnlocked(KlausSystemLockScreenPlatform(), [args[@"autoUnlock"] boolValue], ^{ return KlausSystemAncestryTrusted(); }, ^{ Check(); }, ^(double seconds) { Pause(seconds); }, ^{ PostedAt = NowMs(); });
    NSDictionary *app = Dict(args[@"app"]); NSString *name = Text(app[@"name"]).length ? Text(app[@"name"]) : Text(app[@"input"]);
    BOOL confirmedGrace = IsConfirmedActionGrace(args);
    if (!confirmedGrace) {
        if (NowMs() < [args[@"cooldownUntil"] doubleValue]) Fail(KlausInteractionWaitMessage(name));
        double idle = SecondsSinceDiscretePhysicalInput();
        if (!isfinite(idle) || idle < 0) Fail(@"User input presence could not be determined");
        double own = [args[@"lastOwnInputAt"] doubleValue], sinceOwn = own > 0 ? (NowMs() - own) / 1000 : INFINITY;
        if (PostedAt > own) sinceOwn = (NowMs() - PostedAt) / 1000;
        if (KlausUserIsInteracting(idle, sinceOwn)) { CooldownUntil = NowMs() + 2000; Fail(KlausInteractionWaitMessage(name)); }
    }
    if (!CGPreflightPostEventAccess()) Fail(@"Input injection permission is unavailable");
    return unlocked;
}
static void Foreground(NSRunningApplication *app) {
    Check(); if (NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier != app.processIdentifier) Fail(@"Approved application lost keyboard focus; read fresh app state");
}
static NSDictionary *SelectWindow(NSArray<NSDictionary *> *infos, pid_t pid, CGWindowID identifier, CGRect bounds) {
    NSMutableArray *matches = [NSMutableArray array];
    for (NSDictionary *info in infos) {
        if ([info[(__bridge NSString *)kCGWindowOwnerPID] intValue] != pid) continue;
        CGRect frame;
        if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)info[(__bridge NSString *)kCGWindowBounds], &frame)
            || frame.size.width <= 0 || frame.size.height <= 0) continue;
        if (identifier != kCGNullWindowID) {
            if ([info[(__bridge NSString *)kCGWindowNumber] unsignedIntValue] == identifier && SameRectangle(frame, bounds)) return info;
        } else if (bounds.size.width > 0 && bounds.size.height > 0 && SameRectangle(frame, bounds)) [matches addObject:info];
    }
    if (matches.count > 1) Fail(@"Approved window identity is ambiguous; request fresh app state");
    return matches.firstObject;
}
static CGWindowID WindowIdentifier(AXUIElementRef window) {
    // Prefer the OS window identity over bounds: dialogs and overlapping windows
    // can share a frame. Older systems retain the unique-frame fallback.
    if (!PrivateSpiDisabled()) {
        typedef AXError (*WindowIdFunction)(AXUIElementRef, CGWindowID *);
        static WindowIdFunction function = NULL;
        static dispatch_once_t once;
        dispatch_once(&once, ^{ function = (WindowIdFunction)dlsym(RTLD_DEFAULT, "_AXUIElementGetWindow"); });
        CGWindowID identifier = kCGNullWindowID;
        if (function && function(window, &identifier) == kAXErrorSuccess && identifier != kCGNullWindowID) return identifier;
    }
    id number = CopyAttribute(window, CFSTR("AXWindowNumber"));
    return [number isKindOfClass:NSNumber.class] ? [number unsignedIntValue] : kCGNullWindowID;
}
static BOOL WithinFrameTolerance(CGRect a, CGRect b, double x, double y, double w, double h) {
    return fabs(a.origin.x - b.origin.x) <= x && fabs(a.origin.y - b.origin.y) <= y
        && fabs(a.size.width - b.size.width) <= w && fabs(a.size.height - b.size.height) <= h;
}
static NSDictionary *ResolveAppWindow(NSArray<NSDictionary *> *infos, pid_t pid, CGWindowID identifier, CGRect axBounds, BOOL allowSingleWindowFallback) {
    if (identifier == kCGNullWindowID && !CGRectIsEmpty(axBounds)) {
        NSDictionary *exact = SelectWindow(infos, pid, identifier, axBounds);
        if (exact) return exact;
    }
    NSMutableArray *inset = [NSMutableArray array], *normal = [NSMutableArray array], *large = [NSMutableArray array];
    for (NSDictionary *info in infos) {
        if ([info[(__bridge NSString *)kCGWindowOwnerPID] intValue] != pid) continue;
        CGRect frame = WindowServerBounds(info);
        if (CGRectIsEmpty(frame)) continue;
        if (identifier != kCGNullWindowID) {
            if ([info[(__bridge NSString *)kCGWindowNumber] unsignedIntValue] == identifier) return info;
            continue;
        }
        if (!CGRectIsEmpty(axBounds) && WithinFrameTolerance(frame, axBounds, 24, 36, 48, 64)) [inset addObject:info];
        if (allowSingleWindowFallback && frame.size.width >= 60 && frame.size.height >= 40) {
            [large addObject:info];
            if ([info[(__bridge NSString *)kCGWindowLayer] intValue] == 0) [normal addObject:info];
        }
    }
    if (inset.count == 1) return inset.firstObject;
    NSArray *fallback = normal.count ? normal : large;
    return fallback.count == 1 ? fallback.firstObject : nil;
}
static NSArray *CollectAxWindows(AXUIElementRef app, NSArray **rawWindowsOut) {
    NSArray *windows = Children(app, kAXWindowsAttribute);
    if (rawWindowsOut) *rawWindowsOut = windows;
    id focusedElement = CopyAttribute(app, kAXFocusedUIElementAttribute);
    id focusedParent = IsElement(focusedElement) ? CopyAttribute((__bridge AXUIElementRef)focusedElement, kAXWindowAttribute) : nil;
    NSMutableArray *axCandidates = [NSMutableArray array];
    for (id candidate in @[CopyAttribute(app, kAXFocusedWindowAttribute) ?: NSNull.null, CopyAttribute(app, kAXMainWindowAttribute) ?: NSNull.null, focusedParent ?: NSNull.null]) {
        if (IsElement(candidate) && ![axCandidates containsObject:candidate]) [axCandidates addObject:candidate];
    }
    for (id candidate in windows) if (IsElement(candidate) && ![axCandidates containsObject:candidate]) [axCandidates addObject:candidate];
    NSMutableArray *resolved = [NSMutableArray array];
    for (id candidate in axCandidates) {
        for (id window in @[candidate, CopyAttribute((__bridge AXUIElementRef)candidate, kAXWindowAttribute) ?: NSNull.null]) {
            if (!IsElement(window) || [resolved containsObject:window]) continue;
            NSString *role = Attribute((__bridge AXUIElementRef)window, kAXRoleAttribute);
            if ([role isEqualToString:@"AXMenuBar"] || [role isEqualToString:@"AXApplication"]) continue;
            [resolved addObject:window];
        }
    }
    return resolved;
}
static NSDictionary *ResolveOnScreenWindow(AXUIElementRef app, pid_t pid, NSArray<NSDictionary *> *infos, id *rootOut, NSArray **axWindowsOut, NSArray **rawWindowsOut) {
    NSArray *axWindows = CollectAxWindows(app, rawWindowsOut);
    if (axWindowsOut) *axWindowsOut = axWindows;
    id root = nil;
    NSDictionary *selected = nil;
    for (id window in axWindows) {
        AXUIElementRef axWindow = (__bridge AXUIElementRef)window;
        if ([CopyAttribute(axWindow, kAXMinimizedAttribute) isEqual:@YES]) continue;
        selected = ResolveAppWindow(infos, pid, WindowIdentifier(axWindow), ElementBounds(axWindow), NO);
        if (selected) { root = window; break; }
    }
    if (!selected) {
        selected = ResolveAppWindow(infos, pid, kCGNullWindowID, CGRectZero, YES);
        root = axWindows.firstObject ?: (__bridge id)app;
    }
    if (selected && rootOut) *rootOut = root;
    return selected;
}
static NSDictionary *ClassifyWindowAvailability(
    NSArray<NSDictionary *> *onScreenInfos,
    NSArray<NSDictionary *> *allInfos,
    NSArray<NSDictionary *> *axDescriptors,
    pid_t pid,
    CGWindowID requestedWindowId,
    KlausWindowSpaceState (^spaceClassifier)(CGWindowID windowId)
) {
    if (requestedWindowId != kCGNullWindowID) {
        NSDictionary *onScreen = WindowInfoById(onScreenInfos, requestedWindowId);
        if (onScreen && [onScreen[(__bridge NSString *)kCGWindowOwnerPID] intValue] == pid && !CGRectIsEmpty(WindowServerBounds(onScreen))) {
            return @{@"status": @"onScreen", @"windowId": @(requestedWindowId)};
        }
    }
    NSDictionary *firstMinimized = nil;
    for (NSDictionary *desc in axDescriptors) {
        CGWindowID axWid = [desc[@"windowId"] unsignedIntValue];
        if ([desc[@"minimized"] boolValue]) {
            if (requestedWindowId == kCGNullWindowID || axWid == kCGNullWindowID || axWid == requestedWindowId) {
                if (!firstMinimized) firstMinimized = desc;
            }
            continue;
        }
        if (requestedWindowId != kCGNullWindowID && axWid != kCGNullWindowID && axWid != requestedWindowId) continue;
        CGRect axBounds = [desc[@"bounds"] isKindOfClass:NSDictionary.class] ? ReadRectangle(desc[@"bounds"]) : CGRectZero;
        NSDictionary *visible = ResolveAppWindow(onScreenInfos, pid, axWid, axBounds, NO);
        if (visible) {
            CGWindowID visibleWid = [visible[(__bridge NSString *)kCGWindowNumber] unsignedIntValue];
            if (requestedWindowId == kCGNullWindowID || visibleWid == requestedWindowId) {
                return @{@"status": @"onScreen", @"windowId": @(visibleWid)};
            }
            continue;
        }
        NSDictionary *offInfo = ResolveAppWindow(allInfos, pid, axWid, axBounds, NO);
        if (offInfo) {
            CGWindowID wid = [offInfo[(__bridge NSString *)kCGWindowNumber] unsignedIntValue];
            if (requestedWindowId != kCGNullWindowID && wid != requestedWindowId) continue;
            if (![offInfo[(__bridge NSString *)kCGWindowIsOnscreen] boolValue]) {
                KlausWindowSpaceState spaceState = spaceClassifier ? spaceClassifier(wid) : KlausWindowSpaceUnknown;
                if (spaceState != KlausWindowSpaceActive) {
                    NSMutableDictionary *found = [@{@"status": @"otherSpace", @"windowId": @(wid)} mutableCopy];
                    if (desc[@"axWindow"]) found[@"axWindow"] = desc[@"axWindow"];
                    return found;
                }
            }
        } else if (requestedWindowId == kCGNullWindowID && axBounds.size.width >= 60 && axBounds.size.height >= 40) {
            CGWindowID fallbackWid = axWid;
            NSUInteger offScreenNormalCount = 0;
            for (NSDictionary *info in allInfos) {
                if ([info[(__bridge NSString *)kCGWindowOwnerPID] intValue] != pid) continue;
                if ([info[(__bridge NSString *)kCGWindowIsOnscreen] boolValue] || [info[(__bridge NSString *)kCGWindowLayer] intValue] != 0) continue;
                NSNumber *alpha = info[(__bridge NSString *)kCGWindowAlpha];
                if (alpha && alpha.doubleValue <= 0.01) continue;
                CGRect frame = WindowServerBounds(info);
                if (frame.size.width < 60 || frame.size.height < 40) continue;
                offScreenNormalCount++;
                if (fallbackWid == kCGNullWindowID) fallbackWid = [info[(__bridge NSString *)kCGWindowNumber] unsignedIntValue];
            }
            if (offScreenNormalCount > 0) {
                NSMutableDictionary *found = [@{@"status": @"otherSpace", @"windowId": @(offScreenNormalCount == 1 ? fallbackWid : axWid)} mutableCopy];
                if (desc[@"axWindow"]) found[@"axWindow"] = desc[@"axWindow"];
                return found;
            }
        }
    }
    for (NSDictionary *info in allInfos) {
        if ([info[(__bridge NSString *)kCGWindowOwnerPID] intValue] != pid) continue;
        CGWindowID wid = [info[(__bridge NSString *)kCGWindowNumber] unsignedIntValue];
        if (requestedWindowId != kCGNullWindowID && wid != requestedWindowId) continue;
        if ([info[(__bridge NSString *)kCGWindowIsOnscreen] boolValue]) {
            if (requestedWindowId != kCGNullWindowID && wid == requestedWindowId) return @{@"status": @"onScreen", @"windowId": @(wid)};
            continue;
        }
        if ([info[(__bridge NSString *)kCGWindowLayer] intValue] != 0) continue;
        NSNumber *alpha = info[(__bridge NSString *)kCGWindowAlpha];
        if (alpha && alpha.doubleValue <= 0.01) continue;
        CGRect frame = WindowServerBounds(info);
        if (frame.size.width < 60 || frame.size.height < 40) continue;
        KlausWindowSpaceState spaceState = spaceClassifier ? spaceClassifier(wid) : KlausWindowSpaceUnknown;
        if (spaceState == KlausWindowSpaceOther || (spaceState == KlausWindowSpaceUnknown && requestedWindowId != kCGNullWindowID && wid == requestedWindowId && !firstMinimized)) {
            return @{@"status": @"otherSpace", @"windowId": @(wid)};
        }
    }
    if (firstMinimized) {
        NSMutableDictionary *minimized = [@{@"status": @"minimized", @"windowId": firstMinimized[@"windowId"] ?: @0} mutableCopy];
        if (firstMinimized[@"axWindow"]) minimized[@"axWindow"] = firstMinimized[@"axWindow"];
        return minimized;
    }
    return nil;
}
static NSString *UnavailableWindowErrorMessage(NSDictionary *availability, NSString *appName) {
    NSString *status = Text(availability[@"status"]);
    NSString *display = Clean(appName).length ? Clean(appName) : @"the approved application";
    CGWindowID wid = [availability[@"windowId"] unsignedIntValue];
    if ([status isEqualToString:@"otherSpace"]) {
        if (wid != kCGNullWindowID) {
            return [NSString stringWithFormat:@"Approved window %u of %@ is on another macOS Space (desktop or full-screen Space) and could not be switched to automatically. Switch to that Space or move the window to the current desktop, then retry", wid, display];
        }
        return [NSString stringWithFormat:@"Approved application %@ has its window on another macOS Space (desktop or full-screen Space) and could not be switched to automatically. Switch to that Space or move the window to the current desktop, then retry", display];
    }
    if ([status isEqualToString:@"minimized"]) {
        return [NSString stringWithFormat:@"Approved application %@ only has minimized windows in the Dock; restore a window and read fresh app state", display];
    }
    return @"Approved window could not be identified uniquely; no desktop fallback was captured";
}
static NSDictionary *InspectUnavailableAppWindows(AXUIElementRef app, pid_t pid, CGWindowID requestedWindowId) {
    NSArray *onScreen = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
    NSArray *all = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionAll | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
    NSArray *axWindows = CollectAxWindows(app, NULL);
    NSMutableArray<NSDictionary *> *descriptors = [NSMutableArray array];
    for (id window in axWindows) {
        AXUIElementRef axWindow = (__bridge AXUIElementRef)window;
        CGRect bounds = ElementBounds(axWindow);
        BOOL minimized = [CopyAttribute(axWindow, kAXMinimizedAttribute) isEqual:@YES];
        NSMutableDictionary *desc = [@{@"windowId": @(WindowIdentifier(axWindow)), @"minimized": minimized ? @YES : @NO, @"axWindow": window} mutableCopy];
        if (bounds.size.width > 0 && bounds.size.height > 0) desc[@"bounds"] = Rectangle(bounds);
        [descriptors addObject:desc];
    }
    const KlausSkyLightSymbols *sl = ActiveSkyLight();
    NSSet<NSNumber *> *activeSpaces = ActiveSpaceIds(sl);
    return ClassifyWindowAvailability(onScreen, all, descriptors, pid, requestedWindowId, ^KlausWindowSpaceState(CGWindowID windowId) {
        return QueryWindowSpaceState(sl, activeSpaces, windowId);
    });
}
static BOOL ResolveProcessSerialNumber(const KlausSkyLightSymbols *sl, pid_t pid, CGWindowID windowId, KlausProcessSerialNumber *psnOut) {
    if (!sl || !psnOut || pid <= 0) return NO;
    KlausProcessSerialNumber psn = {0, 0};
    BOOL found = NO;
    if (windowId != kCGNullWindowID && sl->mainConnectionId && sl->getWindowOwner && sl->getConnectionPsn) {
        uint32_t cid = sl->mainConnectionId(), ownerCid = 0;
        if (cid && sl->getWindowOwner(cid, windowId, &ownerCid) == kCGErrorSuccess && ownerCid
            && sl->getConnectionPsn(ownerCid, &psn) == kCGErrorSuccess) found = YES;
    }
    if (!found && sl->getProcessForPid && sl->getProcessForPid(pid, &psn) == noErr) found = YES;
    if (!found) return NO;
    if (sl->getProcessPid) {
        pid_t resolvedPid = 0;
        if (sl->getProcessPid(&psn, &resolvedPid) != noErr || resolvedPid != pid) return NO;
    }
    *psnOut = psn;
    return YES;
}
static BOOL PostSkyLightKeyWindowRecord(const KlausSkyLightSymbols *sl, const KlausProcessSerialNumber *psn, uint32_t windowId, uint8_t kind) {
    if (!sl || !sl->postEventRecordTo || !psn || !windowId) return NO;
    uint8_t record[0xF8];
    memset(record, 0, sizeof(record));
    record[0x04] = 0xF8;
    record[0x08] = kind;
    record[0x3A] = 0x10;
    uint32_t leWindowId = CFSwapInt32HostToLittle(windowId);
    memcpy(record + 0x3C, &leWindowId, sizeof(leWindowId));
    memset(record + 0x20, 0xFF, 0x10);
    return sl->postEventRecordTo(psn, record) == kCGErrorSuccess;
}
static BOOL WaitForWindowOnCurrentSpace(NSRunningApplication *app, AXUIElementRef appAx, CGWindowID targetWindowId, double timeoutSeconds) {
    const KlausSkyLightSymbols *sl = ActiveSkyLight();
    double limit = CFAbsoluteTimeGetCurrent() + timeoutSeconds;
    CGRect stableBounds = CGRectZero;
    double stableSince = 0, spaceStableSince = CFAbsoluteTimeGetCurrent();
    NSSet<NSNumber *> *lastSpaces = ActiveSpaceIds(sl);
    while (CFAbsoluteTimeGetCurrent() < limit) {
        Check();
        double now = CFAbsoluteTimeGetCurrent();
        NSSet<NSNumber *> *currentSpaces = ActiveSpaceIds(sl);
        if (currentSpaces && (!lastSpaces || ![currentSpaces isEqualToSet:lastSpaces])) {
            lastSpaces = currentSpaces;
            spaceStableSince = now;
        }
        NSArray *onScreen = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
        NSDictionary *matched = nil;
        if (targetWindowId != kCGNullWindowID) {
            NSDictionary *candidate = WindowInfoById(onScreen, targetWindowId);
            if (candidate && [candidate[(__bridge NSString *)kCGWindowOwnerPID] intValue] == app.processIdentifier && !CGRectIsEmpty(WindowServerBounds(candidate))) {
                matched = candidate;
            }
        } else {
            id root = nil;
            matched = ResolveOnScreenWindow(appAx, app.processIdentifier, onScreen, &root, NULL, NULL);
        }
        BOOL onActiveSpace = YES;
        if (matched && currentSpaces.count) {
            CGWindowID matchedWid = [matched[(__bridge NSString *)kCGWindowNumber] unsignedIntValue];
            KlausWindowSpaceState spaceState = QueryWindowSpaceState(sl, currentSpaces, matchedWid);
            onActiveSpace = (spaceState == KlausWindowSpaceActive || spaceState == KlausWindowSpaceUnknown);
        }
        BOOL inFront = NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier == app.processIdentifier
            || (app.activationPolicy != NSApplicationActivationPolicyRegular && app.active);
        if (matched && onActiveSpace && inFront) {
            CGRect frame = WindowServerBounds(matched);
            if (CGRectIsEmpty(stableBounds) || !SameRectangle(stableBounds, frame)) {
                stableBounds = frame;
                stableSince = now;
            }
            if (now - stableSince >= 0.16 && now - spaceStableSince >= 0.22) return YES;
        } else {
            stableBounds = CGRectZero;
            stableSince = 0;
        }
        Pause(0.04);
    }
    return NO;
}
static BOOL TrySwitchToWindowSpace(NSRunningApplication *app, AXUIElementRef appAx, CGWindowID targetWindowId, id initialAxWindow, BOOL allowUnminimize) {
    if (SpaceSwitchDisabled()) return NO;
    const KlausSkyLightSymbols *sl = ActiveSkyLight();
    BOOL postedFocus = NO;
    if (targetWindowId != kCGNullWindowID && sl && sl->setFrontProcessWithOptions) {
        KlausProcessSerialNumber psn = {0, 0};
        if (ResolveProcessSerialNumber(sl, app.processIdentifier, targetWindowId, &psn)
            && sl->setFrontProcessWithOptions(&psn, targetWindowId, 0x200) == kCGErrorSuccess) {
            BOOL keyPosted = PostSkyLightKeyWindowRecord(sl, &psn, targetWindowId, 0x01);
            BOOL mainPosted = PostSkyLightKeyWindowRecord(sl, &psn, targetWindowId, 0x02);
            postedFocus = keyPosted || mainPosted;
        }
    }
    double exposeLimit = CFAbsoluteTimeGetCurrent() + (postedFocus ? 0.5 : 0.12);
    BOOL raised = NO;
    for (;;) {
        Check();
        id targetElement = nil;
        if (IsElement(initialAxWindow)) {
            CGWindowID initialId = WindowIdentifier((__bridge AXUIElementRef)initialAxWindow);
            if (targetWindowId == kCGNullWindowID || initialId == kCGNullWindowID || initialId == targetWindowId) targetElement = initialAxWindow;
        }
        if (!targetElement) {
            NSArray *axWindows = CollectAxWindows(appAx, NULL);
            for (id candidate in axWindows) {
                CGWindowID candidateId = WindowIdentifier((__bridge AXUIElementRef)candidate);
                if (targetWindowId == kCGNullWindowID || candidateId == targetWindowId) { targetElement = candidate; break; }
            }
            if (!targetElement && targetWindowId == kCGNullWindowID) targetElement = axWindows.firstObject;
        }
        if (IsElement(targetElement)) {
            AXUIElementRef axWin = (__bridge AXUIElementRef)targetElement;
            if (allowUnminimize && [CopyAttribute(axWin, kAXMinimizedAttribute) isEqual:@YES]) {
                AXUIElementSetAttributeValue(axWin, kAXMinimizedAttribute, kCFBooleanFalse);
            }
            AXUIElementSetAttributeValue(axWin, kAXMainAttribute, kCFBooleanTrue);
            AXUIElementSetAttributeValue(axWin, kAXFocusedAttribute, kCFBooleanTrue);
            AXUIElementSetAttributeValue(appAx, kAXFrontmostAttribute, kCFBooleanTrue);
            if (AXUIElementPerformAction(axWin, kAXRaiseAction) == kAXErrorSuccess) { raised = YES; break; }
        }
        if (CFAbsoluteTimeGetCurrent() >= exposeLimit) break;
        Pause(0.02);
    }
    if (!postedFocus && !raised) return NO;
    return WaitForWindowOnCurrentSpace(app, appAx, targetWindowId, 2.4);
}
static NSDictionary *Activate(NSDictionary *args) {
    Permissions(NO); BOOL unlocked = NO; if ([args[@"inputAction"] boolValue]) unlocked = GuardInteraction(args);
    NSDictionary *identity = Dict(args[@"app"]); NSRunningApplication *app = nil;
    if (identity[@"pid"]) app = VerifiedApplication(identity);
    else {
        NSString *path = Text(identity[@"path"]);
        if (!path.isAbsolutePath || ![CanonicalPath(path) isEqualToString:path]) Fail(@"Application changed after approval");
        NSURL *url = [NSURL fileURLWithPath:path];
        // Recheck the approved bundle on disk without repeating global resolution.
        NSDictionary *info = CFBridgingRelease(CFBundleCopyInfoDictionaryForURL((__bridge CFURLRef)url));
        if (!info || ![path.pathExtension.lowercaseString isEqualToString:@"app"] ||
            ![Text(info[@"CFBundleIdentifier"]) isEqualToString:Text(identity[@"bundleId"])] ||
            ![NSBundle bundleWithURL:url].executableURL) Fail(@"Application changed after approval");
        __block BOOL finished = NO; __block NSError *failure = nil; __block NSRunningApplication *opened = nil;
        NSWorkspaceOpenConfiguration *configuration = NSWorkspaceOpenConfiguration.configuration; configuration.activates = YES;
        [NSWorkspace.sharedWorkspace openApplicationAtURL:url configuration:configuration completionHandler:^(NSRunningApplication *value, NSError *error) {
            dispatch_async(dispatch_get_main_queue(), ^{ opened = value; failure = error; finished = YES; });
        }];
        WaitUntil(^BOOL { return finished; }, 5); if (failure || !opened) Fail(@"Approved application could not be opened"); app = opened;
        NSMutableDictionary *running = [identity mutableCopy]; running[@"pid"] = @(app.processIdentifier); app = VerifiedApplication(running);
    }
    Check();
    if (app.hidden) [app unhide];
    pid_t targetPid = app.processIdentifier;
    BOOL inputAction = [args[@"inputAction"] boolValue];
    BOOL alreadyFrontmost = (NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier == targetPid)
        || (!inputAction && app.activationPolicy != NSApplicationActivationPolicyRegular && app.active);
    if (!alreadyFrontmost) {
        dispatch_semaphore_t activateSem = dispatch_semaphore_create(0);
        __block BOOL workspaceActivated = NO;
        id observer = [NSWorkspace.sharedWorkspace.notificationCenter
            addObserverForName:NSWorkspaceDidActivateApplicationNotification
            object:nil
            queue:nil
            usingBlock:^(NSNotification *note) {
                NSRunningApplication *activatedApp = note.userInfo[NSWorkspaceApplicationKey];
                if (activatedApp && activatedApp.processIdentifier == targetPid) {
                    workspaceActivated = YES;
                    dispatch_semaphore_signal(activateSem);
                }
            }];
        @try {
            if (@available(macOS 14.0, *)) {
                [NSApp yieldActivationToApplication:app];
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
                [app activateWithOptions:NSApplicationActivateIgnoringOtherApps];
#pragma clang diagnostic pop
                AXUIElementRef target = AXUIElementCreateApplication(targetPid);
                if (target) {
                    AXUIElementSetAttributeValue(target, kAXFrontmostAttribute, kCFBooleanTrue);
                    CFRelease(target);
                }
            } else [app activateWithOptions:NSApplicationActivateIgnoringOtherApps];
            double deadline = CFAbsoluteTimeGetCurrent() + 2.0;
            while (CFAbsoluteTimeGetCurrent() < deadline) {
                Check();
                if (workspaceActivated
                    || NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier == targetPid
                    || (!inputAction && app.activationPolicy != NSApplicationActivationPolicyRegular && app.active)) {
                    break;
                }
                if (RunningSessionLoop && !NSThread.isMainThread) {
                    dispatch_semaphore_wait(activateSem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(20 * NSEC_PER_MSEC)));
                } else {
                    [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.015]];
                }
            }
        } @finally {
            if (observer) [NSWorkspace.sharedWorkspace.notificationCenter removeObserver:observer];
        }
    }
    CGWindowID requestedWindowId = args[@"windowId"] ? (CGWindowID)Numeric(args[@"windowId"], 1, UINT32_MAX) : kCGNullWindowID;
    BOOL observe = [args[@"observeWindow"] boolValue] && app.activationPolicy == NSApplicationActivationPolicyRegular;
    BOOL windowReady = !observe;
    AXUIElementRef appAx = AXUIElementCreateApplication(app.processIdentifier);
    if (appAx) {
        @try {
            NSDictionary *availability = InspectUnavailableAppWindows(appAx, app.processIdentifier, requestedWindowId);
            NSString *status = Text(availability[@"status"]);
            if ([status isEqualToString:@"otherSpace"]) {
                CGWindowID targetWid = [availability[@"windowId"] unsignedIntValue];
                if (targetWid == kCGNullWindowID) targetWid = requestedWindowId;
                TrySwitchToWindowSpace(app, appAx, targetWid, availability[@"axWindow"], !inputAction);
            } else if ([status isEqualToString:@"minimized"] && !inputAction && IsElement(availability[@"axWindow"])) {
                AXUIElementRef axWin = (__bridge AXUIElementRef)availability[@"axWindow"];
                AXUIElementSetAttributeValue(axWin, kAXMinimizedAttribute, kCFBooleanFalse);
                AXUIElementPerformAction(axWin, kAXRaiseAction);
                WaitForWindowOnCurrentSpace(app, appAx, [availability[@"windowId"] unsignedIntValue], 1.2);
            }
            // Application activation can precede the first composited window.
            if (observe) {
                windowReady = (identity[@"pid"] && [status isEqualToString:@"onScreen"])
                    || WaitForWindowOnCurrentSpace(app, appAx, requestedWindowId, 1.2);
            }
        } @finally { CFRelease(appAx); }
    }
    NSMutableDictionary *activated = [Identity(app, Text(identity[@"input"])) mutableCopy];
    if (unlocked) activated[@"autoUnlocked"] = @YES;
    if (observe) activated[@"windowReady"] = @(windowReady);
    return activated;
}
static CFTypeRef CopyAxAttr(AXUIElementRef element, CFStringRef attribute) {
    CFTypeRef value = NULL;
    return AXUIElementCopyAttributeValue(element, attribute, &value) == kAXErrorSuccess ? value : NULL;
}
static BOOL WriteFramedJson(NSDictionary *payload);

static NSDictionary *SetWindowFrame(NSDictionary *args) {
    Permissions(NO);
    BOOL unlocked = NO;
    if ([args[@"inputAction"] boolValue]) unlocked = GuardInteraction(args);
    NSRunningApplication *app = nil;
    if (args[@"pid"]) {
        pid_t reqPid = (pid_t)Numeric(args[@"pid"], 1, INT32_MAX);
        app = [NSRunningApplication runningApplicationWithProcessIdentifier:reqPid];
    } else if (Dict(args[@"app"]).count > 0) {
        NSDictionary *identity = Dict(args[@"app"]);
        if (identity[@"pid"]) {
            app = VerifiedApplication(identity);
        } else {
            NSString *bundleId = Text(identity[@"bundleId"]);
            NSString *name = Text(identity[@"name"]).length ? Text(identity[@"name"]) : Text(identity[@"input"]);
            for (NSRunningApplication *candidate in NSWorkspace.sharedWorkspace.runningApplications) {
                if (candidate.terminated) continue;
                if (bundleId.length && [candidate.bundleIdentifier isEqualToString:bundleId]) { app = candidate; break; }
                if (name.length && [candidate.localizedName caseInsensitiveCompare:name] == NSOrderedSame) { app = candidate; break; }
            }
        }
    } else {
        app = NSWorkspace.sharedWorkspace.frontmostApplication;
    }
    if (!app || app.terminated || app.processIdentifier <= 0) Fail(@"Target application is not running");
    pid_t targetPid = app.processIdentifier;
    CGWindowID requestedWid = args[@"windowId"] ? (CGWindowID)Numeric(args[@"windowId"], 1, UINT32_MAX) : kCGNullWindowID;
    AXUIElementRef appAx = AXUIElementCreateApplication(targetPid);
    if (!appAx) Fail(@"Could not inspect target application windows");
    AXUIElementRef axWindow = NULL;
    @try {
        NSArray *windows = (__bridge_transfer NSArray *)CopyAxAttr(appAx, kAXWindowsAttribute);
        if (requestedWid != kCGNullWindowID && [windows isKindOfClass:NSArray.class]) {
            for (id candidate in windows) {
                if (!IsElement(candidate)) continue;
                AXUIElementRef winRef = (__bridge AXUIElementRef)candidate;
                if (WindowIdentifier(winRef) == requestedWid) {
                    axWindow = (AXUIElementRef)CFRetain(winRef);
                    break;
                }
            }
        }
        if (!axWindow) {
            CFTypeRef focused = CopyAxAttr(appAx, kAXFocusedWindowAttribute);
            if (focused && CFGetTypeID(focused) == AXUIElementGetTypeID()) axWindow = (AXUIElementRef)focused;
            else if (focused) CFRelease(focused);
        }
        if (!axWindow) {
            CFTypeRef mainWin = CopyAxAttr(appAx, kAXMainWindowAttribute);
            if (mainWin && CFGetTypeID(mainWin) == AXUIElementGetTypeID()) axWindow = (AXUIElementRef)mainWin;
            else if (mainWin) CFRelease(mainWin);
        }
        if (!axWindow && [windows isKindOfClass:NSArray.class]) {
            for (id candidate in windows) {
                if (!IsElement(candidate)) continue;
                AXUIElementRef winRef = (__bridge AXUIElementRef)candidate;
                CGRect b = ElementBounds(winRef);
                if (b.size.width >= 60 && b.size.height >= 40) {
                    axWindow = (AXUIElementRef)CFRetain(winRef);
                    break;
                }
            }
        }
        if (!axWindow) Fail(@"Target application has no accessible window to move or resize");

        CGRect current = ElementBounds(axWindow);
        BOOL hasPos = (args[@"x"] != nil || args[@"y"] != nil);
        BOOL hasSize = (args[@"width"] != nil || args[@"height"] != nil);
        double targetX = args[@"x"] != nil ? Numeric(args[@"x"], -16384, 16384) : current.origin.x;
        double targetY = args[@"y"] != nil ? Numeric(args[@"y"], -16384, 16384) : current.origin.y;
        double targetW = args[@"width"] != nil ? Numeric(args[@"width"], 120, 16384) : current.size.width;
        double targetH = args[@"height"] != nil ? Numeric(args[@"height"], 80, 16384) : current.size.height;
        if (!hasPos && !hasSize && ![args[@"focus"] boolValue] && ![args[@"raise"] boolValue]) {
            Fail(@"windowFrame requires x/y, width/height, raise, or focus");
        }
        if (hasPos) {
            CGPoint pt = CGPointMake(targetX, targetY);
            AXValueRef posVal = AXValueCreate(kAXValueCGPointType, &pt);
            if (posVal) {
                AXUIElementSetAttributeValue(axWindow, kAXPositionAttribute, posVal);
                CFRelease(posVal);
            }
        }
        if (hasSize) {
            CGSize sz = CGSizeMake(targetW, targetH);
            AXValueRef sizeVal = AXValueCreate(kAXValueCGSizeType, &sz);
            if (sizeVal) {
                AXUIElementSetAttributeValue(axWindow, kAXSizeAttribute, sizeVal);
                CFRelease(sizeVal);
            }
        }
        if (hasPos && hasSize) {
            CGPoint pt = CGPointMake(targetX, targetY);
            AXValueRef posVal = AXValueCreate(kAXValueCGPointType, &pt);
            if (posVal) {
                AXUIElementSetAttributeValue(axWindow, kAXPositionAttribute, posVal);
                CFRelease(posVal);
            }
        }
        BOOL shouldRaise = (args[@"raise"] == nil) ? YES : [args[@"raise"] boolValue];
        BOOL shouldFocus = [args[@"focus"] boolValue];
        if (shouldRaise || shouldFocus) {
            AXUIElementSetAttributeValue(axWindow, kAXMinimizedAttribute, kCFBooleanFalse);
            AXUIElementPerformAction(axWindow, kAXRaiseAction);
        }
        if (shouldFocus) {
            if (app.hidden) [app unhide];
            if (@available(macOS 14.0, *)) {
                [NSApp yieldActivationToApplication:app];
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
                [app activateWithOptions:NSApplicationActivateIgnoringOtherApps];
#pragma clang diagnostic pop
                AXUIElementSetAttributeValue(appAx, kAXFrontmostAttribute, kCFBooleanTrue);
            } else {
                [app activateWithOptions:NSApplicationActivateIgnoringOtherApps];
            }
        }
        CGRect actual = ElementBounds(axWindow);
        CGWindowID wid = WindowIdentifier(axWindow);
        NSMutableDictionary *out = [@{
            @"windowId": @(wid),
            @"pid": @(targetPid),
            @"appName": app.localizedName ?: @"",
            @"bundleId": app.bundleIdentifier ?: @"",
            @"bounds": Rectangle(actual),
            @"requested": Rectangle(CGRectMake(targetX, targetY, targetW, targetH)),
        } mutableCopy];
        if (unlocked) out[@"autoUnlocked"] = @YES;
        return out;
    } @finally {
        if (axWindow) CFRelease(axWindow);
        CFRelease(appAx);
    }
}

static BOOL gForegroundWatchEnabled = NO;
static id gForegroundWorkspaceObserver = nil;
static AXObserverRef gForegroundAxObserver = NULL;
static pid_t gForegroundAxObservedPid = 0;
static NSString *gForegroundLastSignature = nil;
static uint64_t gForegroundDebounceGen = 0;
static uint64_t gForegroundActivationGen = 0;

static NSRunningApplication *EffectiveForegroundApplication(NSString **outWindowTitle, CGWindowID *outWindowId) {
    NSRunningApplication *front = NSWorkspace.sharedWorkspace.frontmostApplication;
    if (front && !front.terminated && front.processIdentifier > 0 && front.processIdentifier != getpid()) {
        return front;
    }
    pid_t selfPid = getpid();
    pid_t hostPid = HostPid();
    NSArray *infos = CFBridgingRelease(CGWindowListCopyWindowInfo(
        kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
        kCGNullWindowID));
    for (NSDictionary *info in infos) {
        pid_t ownerPid = (pid_t)[info[(__bridge NSString *)kCGWindowOwnerPID] intValue];
        if (ownerPid <= 0 || ownerPid == selfPid) continue;
        NSInteger layer = [info[(__bridge NSString *)kCGWindowLayer] integerValue];
        double alpha = [info[(__bridge NSString *)kCGWindowAlpha] isKindOfClass:NSNumber.class]
            ? [info[(__bridge NSString *)kCGWindowAlpha] doubleValue] : 1.0;
        if (alpha <= 0.05) continue;
        CGRect frame = CGRectZero;
        if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)info[(__bridge NSString *)kCGWindowBounds], &frame)) continue;
        NSString *title = [info[(__bridge NSString *)kCGWindowName] isKindOfClass:NSString.class]
            ? info[(__bridge NSString *)kCGWindowName] : @"";
        if (ownerPid == hostPid && IsHostOverlayTitle(title)) continue;
        NSRunningApplication *candidate = [NSRunningApplication runningApplicationWithProcessIdentifier:ownerPid];
        if (!candidate || candidate.terminated) continue;
        NSString *bundleId = candidate.bundleIdentifier ?: @"";
        BOOL isSpotlightOverlay = [bundleId isEqualToString:@"com.apple.Spotlight"]
            && layer > 0 && frame.size.width >= 200 && frame.size.height >= 36;
        BOOL isStandardAppWindow = (layer == 0 && frame.size.width >= 20 && frame.size.height >= 20);
        if (!isSpotlightOverlay && !isStandardAppWindow) continue;
        if (outWindowTitle) *outWindowTitle = title;
        if (outWindowId) *outWindowId = [info[(__bridge NSString *)kCGWindowNumber] unsignedIntValue];
        return candidate;
    }
    NSRunningApplication *finder = [NSRunningApplication runningApplicationsWithBundleIdentifier:@"com.apple.finder"].firstObject;
    if (finder && !finder.terminated && finder.processIdentifier > 0 && finder.processIdentifier != selfPid) {
        return finder;
    }
    return nil;
}

static NSDictionary *CaptureForegroundSnapshotPayload(void) {
    NSString *fallbackTitle = @"";
    CGWindowID fallbackWid = kCGNullWindowID;
    NSRunningApplication *front = EffectiveForegroundApplication(&fallbackTitle, &fallbackWid);
    if (!front || front.processIdentifier <= 0) return nil;
    pid_t frontPid = front.processIdentifier;
    if (frontPid == getpid()) return nil;
    NSString *appName = front.localizedName ?: @"";
    NSString *bundleId = front.bundleIdentifier ?: @"";
    // Still signal a change so the host can retire the previous foreground.
    // Keep only the local PID for AX subscription and never include selection.
    BOOL secure = [SecureInputStatusEx(YES)[@"active"] boolValue];
    NSDictionary *withheld = @{@"event": @"foregroundChanged", @"pid": @(frontPid),
        @"appName": @"", @"bundleId": @"", @"windowTitle": @"", @"windowId": @0,
        @"secureInputActive": @(secure), @"atMs": @(NowMs())};
    if (secure || IsPrivacyProtectedBundleId(bundleId) || IsPrivacyProtectedBundleId(appName)) return withheld;
    NSString *windowTitle = fallbackTitle ?: @"";
    CGWindowID wid = fallbackWid;
    if (wid == kCGNullWindowID) {
        NSArray *infos = CFBridgingRelease(CGWindowListCopyWindowInfo(
            kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements,
            kCGNullWindowID));
        for (NSDictionary *info in infos) {
            if ([info[(__bridge NSString *)kCGWindowOwnerPID] intValue] != frontPid) continue;
            if ([info[(__bridge NSString *)kCGWindowLayer] integerValue] != 0) continue;
            NSString *title = [info[(__bridge NSString *)kCGWindowName] isKindOfClass:NSString.class]
                ? info[(__bridge NSString *)kCGWindowName] : @"";
            if ((frontPid == HostPid() || frontPid == getpid()) && IsHostOverlayTitle(title)) continue;
            CGRect frame = CGRectZero;
            if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)info[(__bridge NSString *)kCGWindowBounds], &frame)) continue;
            if (frame.size.width < 20 || frame.size.height < 20) continue;
            wid = [info[(__bridge NSString *)kCGWindowNumber] unsignedIntValue];
            windowTitle = title;
            break;
        }
    }
    if (windowTitle.length == 0 && AXIsProcessTrusted()) {
        AXUIElementRef appAx = AXUIElementCreateApplication(frontPid);
        if (appAx) {
            CFTypeRef focused = CopyAxAttr(appAx, kAXFocusedWindowAttribute);
            if (focused && CFGetTypeID(focused) == AXUIElementGetTypeID()) {
                CFTypeRef titleRef = CopyAxAttr((AXUIElementRef)focused, kAXTitleAttribute);
                if (titleRef && CFGetTypeID(titleRef) == CFStringGetTypeID()) {
                    windowTitle = (__bridge NSString *)titleRef;
                }
                if (titleRef) CFRelease(titleRef);
                if (wid == kCGNullWindowID) wid = WindowIdentifier((AXUIElementRef)focused);
            }
            if (focused) CFRelease(focused);
            CFRelease(appAx);
        }
    }
    if ((frontPid == HostPid() || frontPid == getpid()) && IsHostOverlayTitle(windowTitle)) return nil;
    if (IsPrivateBrowsingTitleForBundle(windowTitle, bundleId)) return withheld;
    return @{
        @"event": @"foregroundChanged",
        @"pid": @(frontPid),
        @"appName": appName,
        @"bundleId": bundleId,
        @"path": front.bundleURL.path ?: @"",
        @"windowTitle": windowTitle ?: @"",
        @"windowId": @(wid),
        @"secureInputActive": @(secure),
        @"atMs": @(NowMs()),
    };
}

static void DetachForegroundAxObserverOnMain(void) {
    if (gForegroundAxObserver) {
        CFRunLoopSourceRef src = AXObserverGetRunLoopSource(gForegroundAxObserver);
        if (src) CFRunLoopRemoveSource(CFRunLoopGetMain(), src, kCFRunLoopCommonModes);
        CFRelease(gForegroundAxObserver);
        gForegroundAxObserver = NULL;
        gForegroundAxObservedPid = 0;
    }
}

static void BindForegroundWatchOnMain(pid_t pid, uint64_t generation, unsigned attempt);

static void EmitForegroundWatchSnapshotOnMain(BOOL forceEmit) {
    if (!gForegroundWatchEnabled) return;
    NSDictionary *payload = CaptureForegroundSnapshotPayload();
    if (!payload) return;
    // Activation can be posted before the foreground PID changes. Bind AX
    // to the same settled application that we actually report to the host.
    pid_t pid = [payload[@"pid"] intValue];
    if (pid != gForegroundAxObservedPid) BindForegroundWatchOnMain(pid, ++gForegroundActivationGen, 0);
    NSString *sig = [NSString stringWithFormat:@"%@|%@|%@|%@",
        payload[@"pid"] ?: @0,
        payload[@"bundleId"] ?: @"",
        payload[@"windowTitle"] ?: @"",
        payload[@"windowId"] ?: @0];
    if (!forceEmit && gForegroundLastSignature && [gForegroundLastSignature isEqualToString:sig]) {
        return;
    }
    gForegroundLastSignature = sig;
    WriteFramedJson(payload);
}

static void ScheduleForegroundWatchEmitOnMain(BOOL forceEmit) {
    if (!gForegroundWatchEnabled) return;
    uint64_t gen = ++gForegroundDebounceGen;
    int64_t delayNs = forceEmit ? 0 : (int64_t)(80 * NSEC_PER_MSEC);
    if (delayNs == 0) {
        EmitForegroundWatchSnapshotOnMain(YES);
        return;
    }
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, delayNs), dispatch_get_main_queue(), ^{
        if (!gForegroundWatchEnabled || gen != gForegroundDebounceGen) return;
        EmitForegroundWatchSnapshotOnMain(NO);
    });
}

static void KlausForegroundAxCallback(AXObserverRef observer, AXUIElementRef element, CFStringRef notification, void *refcon) {
    (void)element; (void)notification; (void)refcon;
    if (!gForegroundWatchEnabled || observer != gForegroundAxObserver) return;
    ScheduleForegroundWatchEmitOnMain(NO);
}

static BOOL AttachForegroundAxObserverForPidOnMain(pid_t pid, BOOL requireWindow) {
    AXUIElementRef appAx = AXUIElementCreateApplication(pid);
    if (!appAx) return NO;
    AXUIElementSetMessagingTimeout(appAx, 0.2f);
    // During a cold launch the application can be active before its AX
    // endpoint is initialized. Subscriptions made then can stay silent.
    if (requireWindow) {
        CFTypeRef focused = CopyAxAttr(appAx, kAXFocusedWindowAttribute);
        BOOL ready = focused && CFGetTypeID(focused) == AXUIElementGetTypeID();
        if (focused) CFRelease(focused);
        if (!ready) { CFRelease(appAx); return NO; }
    }
    AXObserverRef obs = NULL;
    if (AXObserverCreate(pid, KlausForegroundAxCallback, &obs) != kAXErrorSuccess || !obs) {
        CFRelease(appAx);
        return NO;
    }
    AXError focus = AXObserverAddNotification(obs, appAx, kAXFocusedWindowChangedNotification, NULL);
    AXError title = AXObserverAddNotification(obs, appAx, kAXTitleChangedNotification, NULL);
    CFRelease(appAx);
    CFRunLoopSourceRef src = AXObserverGetRunLoopSource(obs);
    if (!src || (focus != kAXErrorSuccess && title != kAXErrorSuccess)
        || (requireWindow && (focus == kAXErrorCannotComplete || title == kAXErrorCannotComplete))) {
        CFRelease(obs);
        return NO;
    }
    CFRunLoopAddSource(CFRunLoopGetMain(), src, kCFRunLoopCommonModes);
    gForegroundAxObserver = obs;
    gForegroundAxObservedPid = pid;
    return YES;
}

static void BindForegroundWatchOnMain(pid_t pid, uint64_t generation, unsigned attempt) {
    if (!gForegroundWatchEnabled || generation != gForegroundActivationGen) return;
    if (pid <= 0 || pid == getpid() || NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier != pid) return;
    if (gForegroundAxObserver && gForegroundAxObservedPid == pid) return;
    DetachForegroundAxObserverOnMain();
    if (!AXIsProcessTrusted()) return;
    // Bounded launch recovery, not a periodic foreground scan. On the last
    // attempt also support apps that start without a focused window.
    if (AttachForegroundAxObserverForPidOnMain(pid, attempt < 3)) {
        if (attempt) ScheduleForegroundWatchEmitOnMain(NO);
    } else if (attempt < 3) {
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (80LL << attempt) * NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
            BindForegroundWatchOnMain(pid, generation, attempt + 1);
        });
    }
}

static void StopForegroundWatchRpc(void) {
    void (^teardown)(void) = ^{
        gForegroundWatchEnabled = NO;
        gForegroundDebounceGen += 1;
        gForegroundActivationGen += 1;
        gForegroundLastSignature = nil;
        if (gForegroundWorkspaceObserver) {
            [NSWorkspace.sharedWorkspace.notificationCenter removeObserver:gForegroundWorkspaceObserver];
            gForegroundWorkspaceObserver = nil;
        }
        DetachForegroundAxObserverOnMain();
    };
    if (NSThread.isMainThread) teardown();
    else dispatch_sync(dispatch_get_main_queue(), teardown);
}

static NSDictionary *SetForegroundWatchRpc(NSDictionary *args) {
    BOOL enabled = [args[@"enabled"] boolValue];
    if (!enabled) {
        StopForegroundWatchRpc();
        return @{@"enabled": @NO, @"watching": @NO};
    }
    __block NSDictionary *initial = nil;
    void (^setup)(void) = ^{
        gForegroundWatchEnabled = YES;
        gForegroundLastSignature = nil;
        if (!gForegroundWorkspaceObserver) {
            gForegroundWorkspaceObserver = [NSWorkspace.sharedWorkspace.notificationCenter
                addObserverForName:NSWorkspaceDidActivateApplicationNotification
                object:nil
                queue:NSOperationQueue.mainQueue
                usingBlock:^(NSNotification *note) {
                    if (!gForegroundWatchEnabled) return;
                    (void)note;
                    ++gForegroundActivationGen;
                    ScheduleForegroundWatchEmitOnMain(NO);
                }];
        }
        initial = CaptureForegroundSnapshotPayload();
        if (initial) {
            BindForegroundWatchOnMain([initial[@"pid"] intValue], ++gForegroundActivationGen, 0);
            gForegroundLastSignature = [NSString stringWithFormat:@"%@|%@|%@|%@",
                initial[@"pid"] ?: @0,
                initial[@"bundleId"] ?: @"",
                initial[@"windowTitle"] ?: @"",
                initial[@"windowId"] ?: @0];
        }
    };
    if (NSThread.isMainThread) setup();
    else dispatch_sync(dispatch_get_main_queue(), setup);
    NSMutableDictionary *res = [@{
        @"enabled": @YES,
        @"watching": @YES,
        @"axObserverAttached": (gForegroundAxObserver != NULL) ? @YES : @NO,
    } mutableCopy];
    if (initial) {
        res[@"initial"] = initial;
        res[@"current"] = initial;
    }
    return res;
}

static NSDictionary *Window(AXUIElementRef app, pid_t pid, id *rootOut, BOOL allowAppearance) {
    double start = CFAbsoluteTimeGetCurrent(), limit = start + (allowAppearance ? 1 : 0), lastTrace = 0;
    BOOL attemptedSpaceSwitch = NO;
    for (;;) {
        Check();
        NSArray *infos = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
        NSArray *axCandidates = nil, *windows = nil;
        id root = nil;
        NSDictionary *selected = ResolveOnScreenWindow(app, pid, infos, &root, &axCandidates, &windows);
        if (selected) {
            *rootOut = root;
            NSNumber *identifier = selected[(__bridge NSString *)kCGWindowNumber];
            return @{ @"windowId": identifier, @"bounds": Rectangle(WindowServerBounds(selected)), @"path": [NSString stringWithFormat:@"w%@", identifier] };
        }
        if (axCandidates.count) {
            id focused = axCandidates.firstObject;
            NSUInteger index = [windows indexOfObject:focused];
            CGRect bounds = ElementBounds((__bridge AXUIElementRef)focused);
            CGWindowID identifier = WindowIdentifier((__bridge AXUIElementRef)focused);
            if ([NSProcessInfo.processInfo.environment[@"KLAUS_COMPUTER_USE_DIAGNOSTICS"] isEqualToString:@"1"] && !selected && CFAbsoluteTimeGetCurrent() - lastTrace > 0.25) {
                NSMutableArray *candidates = [NSMutableArray array];
                for (NSDictionary *info in infos) if ([info[(__bridge NSString *)kCGWindowOwnerPID] intValue] == pid) [candidates addObject:@{@"id": info[(__bridge NSString *)kCGWindowNumber] ?: @0, @"layer": info[(__bridge NSString *)kCGWindowLayer] ?: @0, @"bounds": info[(__bridge NSString *)kCGWindowBounds] ?: @{}}];
                NSMutableArray *allCandidates = [NSMutableArray array];
                NSArray *all = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionAll, kCGNullWindowID));
                for (NSDictionary *info in all) if ([info[(__bridge NSString *)kCGWindowOwnerPID] intValue] == pid) [allCandidates addObject:@{@"id": info[(__bridge NSString *)kCGWindowNumber] ?: @0, @"onscreen": info[(__bridge NSString *)kCGWindowIsOnscreen] ?: @NO, @"bounds": info[(__bridge NSString *)kCGWindowBounds] ?: @{}}];
                NSDictionary *event = @{@"event": @"window-resolution", @"pid": @(pid), @"axWindowId": @(identifier), @"axBounds": Rectangle(bounds), @"axWindowCount": @(windows.count), @"listed": (index != NSNotFound ? @YES : @NO), @"candidates": candidates, @"allCandidates": allCandidates};
                NSData *data = [NSJSONSerialization dataWithJSONObject:event options:0 error:nil];
                if (data) fprintf(stderr, "%s\n", [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding].UTF8String);
                lastTrace = CFAbsoluteTimeGetCurrent();
            }
        }
        NSDictionary *unavailable = InspectUnavailableAppWindows(app, pid, kCGNullWindowID);
        NSString *status = Text(unavailable[@"status"]);
        if (allowAppearance && !attemptedSpaceSwitch && [status isEqualToString:@"otherSpace"] && !SpaceSwitchDisabled()) {
            NSRunningApplication *running = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
            if (running) {
                attemptedSpaceSwitch = YES;
                if (TrySwitchToWindowSpace(running, app, [unavailable[@"windowId"] unsignedIntValue], unavailable[@"axWindow"], YES)) continue;
            }
        }
        if (([status isEqualToString:@"otherSpace"] || [status isEqualToString:@"minimized"])
            && (!allowAppearance || attemptedSpaceSwitch || CFAbsoluteTimeGetCurrent() - start >= 0.15)) {
            NSString *appName = [NSRunningApplication runningApplicationWithProcessIdentifier:pid].localizedName ?: @"";
            Fail(UnavailableWindowErrorMessage(unavailable, appName));
        }
        if (CFAbsoluteTimeGetCurrent() >= limit) Fail(@"Approved window could not be identified uniquely; no desktop fallback was captured");
        // Only observations wait through window creation and focus transitions.
        Pause(0.03);
    }
}
static NSMutableDictionary *Describe(AXUIElementRef element, NSString *path, NSUInteger depth) {
    NSMutableDictionary *node = [@{@"path": path, @"depth": @(depth)} mutableCopy];
    NSArray *names = @[@"role", @"subrole", @"title", @"label", @"identifier", @"value", @"description", @"help"];
    NSArray *attributes = @[(__bridge NSString *)kAXRoleAttribute, (__bridge NSString *)kAXSubroleAttribute, (__bridge NSString *)kAXTitleAttribute,
        @"AXLabel", (__bridge NSString *)kAXIdentifierAttribute, (__bridge NSString *)kAXValueAttribute, (__bridge NSString *)kAXDescriptionAttribute, (__bridge NSString *)kAXHelpAttribute];
    for (NSUInteger i = 0; i < names.count; i++) {
        if ([names[i] isEqualToString:@"value"] && [node[@"subrole"] isEqualToString:@"AXSecureTextField"]) continue;
        NSString *value = Attribute(element, (__bridge CFStringRef)attributes[i]); if (value.length) node[names[i]] = value;
    }
    // Secure text fields must never expose their AXValue or selection contents.
    if ([node[@"subrole"] isEqualToString:@"AXSecureTextField"]) [node removeObjectForKey:@"value"];
    NSString *description = NSAccessibilityRoleDescription(node[@"role"] ?: @"", node[@"subrole"] ?: @"");
    if (description.length) node[@"roleDescription"] = description;
    node[@"name"] = node[@"title"] ?: node[@"label"] ?: node[@"identifier"] ?: @"";
    Boolean settable = false; AXUIElementIsAttributeSettable(element, kAXValueAttribute, &settable); node[@"settable"] = settable ? @YES : @NO;
    for (NSString *name in @[@"enabled", @"focused"]) {
        id value = CopyAttribute(element, [name isEqualToString:@"enabled"] ? kAXEnabledAttribute : kAXFocusedAttribute);
        if ([value isKindOfClass:NSNumber.class]) node[name] = [value boolValue] ? @YES : @NO;
    }
    id busy = CopyAttribute(element, CFSTR("AXElementBusy"));
    if ([busy isKindOfClass:NSNumber.class]) node[@"busy"] = [busy boolValue] ? @YES : @NO;
    CFArrayRef raw = NULL; NSMutableArray *actions = [NSMutableArray array];
    if (AXUIElementCopyActionNames(element, &raw) == kAXErrorSuccess && raw) {
        NSArray *values = CFBridgingRelease(raw);
        for (NSString *name in values) { if (actions.count >= 64) break; CFStringRef label = NULL;
            AXUIElementCopyActionDescription(element, (__bridge CFStringRef)name, &label);
            [actions addObject:@{@"raw": name, @"description": label ? CFBridgingRelease(label) : @""}]; }
    }
    node[@"actions"] = actions; CGRect rect = ElementBounds(element); if (rect.size.width > 0 && rect.size.height > 0) node[@"bounds"] = Rectangle(rect);
    return node;
}
static void WalkWithLimit(AXUIElementRef element, NSString *path, NSUInteger depth, NSMutableArray *nodes, NSUInteger *textBudget, BOOL *truncated, NSUInteger maxNodes, NSUInteger maxTextBudget) {
    if (nodes.count >= maxNodes || depth > 16 || *textBudget > maxTextBudget || [path componentsSeparatedByString:@"."].count > 36) { *truncated = YES; return; }
    NSMutableDictionary *node = Describe(element, path, depth); NSArray *children = Children(element, kAXChildrenAttribute);
    // Chromium nests a web document in several unlabeled one-child AXGroups.
    // They retain their native path, but do not consume semantic tree depth.
    BOOL wrapper = [node[@"role"] isEqualToString:@"AXGroup"] && children.count == 1 && IsElement(children.firstObject)
        && !Text(node[@"title"]).length && !Text(node[@"label"]).length && !Text(node[@"identifier"]).length
        && !Text(node[@"description"]).length && !Text(node[@"value"]).length
        && ![node[@"actions"] count];
    if (wrapper) { WalkWithLimit((__bridge AXUIElementRef)children.firstObject, [path stringByAppendingString:@".0"], depth, nodes, textBudget, truncated, maxNodes, maxTextBudget); return; }
    node[@"index"] = [NSString stringWithFormat:@"%lu", (unsigned long)nodes.count];
    for (id value in node.allValues) if ([value isKindOfClass:NSString.class]) *textBudget += [value length];
    [nodes addObject:node]; if ([node[@"role"] isEqualToString:@"AXButton"]) return;
    for (NSUInteger i = 0; i < children.count; i++) if (IsElement(children[i])) {
        if (nodes.count >= maxNodes) { *truncated = YES; break; }
        WalkWithLimit((__bridge AXUIElementRef)children[i], [path stringByAppendingFormat:@".%lu", (unsigned long)i], depth + 1, nodes, textBudget, truncated, maxNodes, maxTextBudget);
    }
}
static void Walk(AXUIElementRef element, NSString *path, NSUInteger depth, NSMutableArray *nodes, NSUInteger *textBudget, BOOL *truncated) {
    WalkWithLimit(element, path, depth, nodes, textBudget, truncated, 500, 80000);
}

// Lossy quality and long-edge budgets for observation frames: keeps repeated
// per-turn payloads compact while UI text stays legible. Attachment captures
// stay lossless at full resolution unless an explicit detail tier is requested.
static const double ObservationJpegQuality = 0.7;
static const double FastObservationJpegQuality = 0.65;
static const double OriginalObservationJpegQuality = 0.8;
static const double DefaultObservationMaxDimension = 1280.0;
static const double FastObservationMaxDimension = 1024.0;
static const double OriginalObservationMaxDimension = 2560.0;

typedef struct {
    double maxDimension;
    double jpegQuality;
    BOOL hasCrop;
    CGRect cropFraction;
} CaptureOptions;

static CaptureOptions CaptureOptionsFromArgs(NSDictionary *args, BOOL jpeg) {
    CaptureOptions opts;
    opts.maxDimension = jpeg ? DefaultObservationMaxDimension : OriginalObservationMaxDimension;
    opts.jpegQuality = ObservationJpegQuality;
    opts.hasCrop = NO;
    opts.cropFraction = CGRectMake(0, 0, 1, 1);
    if (![args isKindOfClass:NSDictionary.class]) return opts;
    NSString *detail = [args[@"imageDetail"] isKindOfClass:NSString.class] ? args[@"imageDetail"] : nil;
    if ([detail isEqualToString:@"fast"]) {
        opts.maxDimension = FastObservationMaxDimension;
        opts.jpegQuality = FastObservationJpegQuality;
    } else if ([detail isEqualToString:@"original"]) {
        opts.maxDimension = OriginalObservationMaxDimension;
        opts.jpegQuality = OriginalObservationJpegQuality;
    } else if ([detail isEqualToString:@"standard"]) {
        opts.maxDimension = DefaultObservationMaxDimension;
        opts.jpegQuality = ObservationJpegQuality;
    }
    if ([args[@"maxDimension"] isKindOfClass:NSNumber.class]) {
        double v = [args[@"maxDimension"] doubleValue];
        if (isfinite(v) && v >= 64.0 && v <= 4096.0) opts.maxDimension = v;
    }
    if ([args[@"jpegQuality"] isKindOfClass:NSNumber.class]) {
        double q = [args[@"jpegQuality"] doubleValue];
        if (isfinite(q) && q >= 0.2 && q <= 1.0) opts.jpegQuality = q;
    }
    if ([args[@"cropFraction"] isKindOfClass:NSDictionary.class]) {
        NSDictionary *crop = args[@"cropFraction"];
        double x = Numeric(crop[@"x"], 0.0, 1.0);
        double y = Numeric(crop[@"y"], 0.0, 1.0);
        double w = Numeric(crop[@"width"], 0.001, 1.0);
        double h = Numeric(crop[@"height"], 0.001, 1.0);
        if (x + w > 1.0005 || y + h > 1.0005) Fail(@"Crop region extends outside the captured window");
        opts.hasCrop = YES;
        opts.cropFraction = CGRectMake(x, y, fmin(w, 1.0 - x), fmin(h, 1.0 - y));
        // Cropped observations always stay bounded to <= 1280 px; full-frame
        // `imageDetail: "original"` remains the 2560 px escape hatch.
        opts.maxDimension = fmin(opts.maxDimension, DefaultObservationMaxDimension);
    }
    return opts;
}

static CGImageRef ScaleCGImageToMaxDimension(CGImageRef source, double maxDimension) {
    if (!source) return NULL;
    size_t srcW = CGImageGetWidth(source);
    size_t srcH = CGImageGetHeight(source);
    if (srcW == 0 || srcH == 0) return NULL;
    double longEdge = (double)(srcW > srcH ? srcW : srcH);
    if (longEdge <= maxDimension) return CGImageRetain(source);
    double scale = maxDimension / longEdge;
    size_t dstW = (size_t)fmax(1.0, floor((double)srcW * scale));
    size_t dstH = (size_t)fmax(1.0, floor((double)srcH * scale));
    CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
    CGContextRef ctx = CGBitmapContextCreate(NULL, dstW, dstH, 8, dstW * 4, cs,
        kCGImageAlphaPremultipliedFirst | kCGBitmapByteOrder32Little);
    CGColorSpaceRelease(cs);
    if (!ctx) return NULL;
    CGContextSetInterpolationQuality(ctx, kCGInterpolationHigh);
    CGContextDrawImage(ctx, CGRectMake(0, 0, (CGFloat)dstW, (CGFloat)dstH), source);
    CGImageRef scaled = CGBitmapContextCreateImage(ctx);
    CGContextRelease(ctx);
    return scaled;
}

static NSData *ComputeLumaGrid(CVPixelBufferRef pixels) {
    if (!pixels) return nil;
    if (CVPixelBufferLockBaseAddress(pixels, kCVPixelBufferLock_ReadOnly) != kCVReturnSuccess) return nil;
    NSData *result = nil;
    const size_t width = CVPixelBufferGetWidth(pixels);
    const size_t height = CVPixelBufferGetHeight(pixels);
    const BOOL planar = CVPixelBufferGetPixelFormatType(pixels) == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
    const size_t bytesPerRow = planar ? CVPixelBufferGetBytesPerRowOfPlane(pixels, 0) : CVPixelBufferGetBytesPerRow(pixels);
    const uint8_t *base = planar ? CVPixelBufferGetBaseAddressOfPlane(pixels, 0) : CVPixelBufferGetBaseAddress(pixels);
    if (base && width > 0 && height > 0 && bytesPerRow >= width * (planar ? 1 : 4)) {
        uint8_t grid[32 * 18];
        for (size_t gy = 0; gy < 18; gy++) {
            size_t y0 = (gy * height) / 18;
            size_t y1 = ((gy + 1) * height) / 18;
            if (y1 <= y0) y1 = y0 + 1 <= height ? y0 + 1 : height;
            size_t stepY = (y1 - y0) > 8 ? (y1 - y0) / 8 : 1;
            for (size_t gx = 0; gx < 32; gx++) {
                size_t x0 = (gx * width) / 32;
                size_t x1 = ((gx + 1) * width) / 32;
                if (x1 <= x0) x1 = x0 + 1 <= width ? x0 + 1 : width;
                size_t stepX = (x1 - x0) > 8 ? (x1 - x0) / 8 : 1;
                uint64_t sum = 0;
                uint64_t count = 0;
                for (size_t y = y0; y < y1; y += stepY) {
                    const uint8_t *row = base + y * bytesPerRow;
                    for (size_t x = x0; x < x1; x += stepX) {
                        if (planar) {
                            sum += row[x];
                        } else {
                            const uint8_t *px = row + x * 4;
                            sum += (77u * px[2] + 150u * px[1] + 29u * px[0]) >> 8;
                        }
                        count++;
                    }
                }
                grid[gy * 32 + gx] = count > 0 ? (uint8_t)(sum / count) : 0;
            }
        }
        result = [NSData dataWithBytes:grid length:sizeof(grid)];
    }
    CVPixelBufferUnlockBaseAddress(pixels, kCVPixelBufferLock_ReadOnly);
    return result;
}

static double LumaGridDiffRatio(NSData *a, NSData *b) {
    if (!a || !b || a.length != 32 * 18 || b.length != 32 * 18) return 1.0;
    const uint8_t *pa = (const uint8_t *)a.bytes;
    const uint8_t *pb = (const uint8_t *)b.bytes;
    NSUInteger changed = 0;
    for (NSUInteger i = 0; i < 32 * 18; i++) {
        int diff = (int)pa[i] - (int)pb[i];
        if (diff < 0) diff = -diff;
        if (diff >= 12) changed++;
    }
    return (double)changed / (double)(32 * 18);
}

static CIContext *SharedCIContext(void) {
    static CIContext *ctx = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ ctx = [CIContext contextWithOptions:nil]; });
    return ctx;
}

static const double ResidentCaptureIdleTimeoutSec = 15.0;

@interface ResidentCapturePool : NSObject <SCStreamOutput, SCStreamDelegate>
@property(nonatomic) SCStream *stream;
@property(nonatomic) dispatch_queue_t sampleQueue;
@property(nonatomic) pid_t pid;
@property(nonatomic) CGWindowID windowId;
@property(nonatomic) CGRect bounds;
@property(nonatomic) CGRect scFrame;
@property(nonatomic) double maxDimension;
@property(nonatomic) NSData *latestLumaGrid;
@property(nonatomic) double latestFrameAtMs;
@property(nonatomic) uint64_t frameSequence;
@property(nonatomic) double lastUsedAt;
@property(nonatomic) NSError *streamError;
@property(nonatomic) BOOL active;
@end

@implementation ResidentCapturePool {
    CVPixelBufferRef _latestPixels;
}
- (instancetype)init {
    self = [super init];
    if (self) {
        _sampleQueue = dispatch_queue_create("com.klaus.computer-use.resident-capture", DISPATCH_QUEUE_SERIAL);
    }
    return self;
}
- (void)dealloc {
    @synchronized(self) {
        if (_latestPixels) { CVPixelBufferRelease(_latestPixels); _latestPixels = NULL; }
    }
}
- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
    (void)stream;
    @synchronized(self) {
        self.streamError = error;
        self.active = NO;
    }
}
- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)buffer ofType:(SCStreamOutputType)type {
    (void)stream;
    if (type != SCStreamOutputTypeScreen || !CMSampleBufferIsValid(buffer)) return;
    CVPixelBufferRef pixels = CMSampleBufferGetImageBuffer(buffer);
    if (!pixels) return;
    NSArray *attachments = (__bridge NSArray *)CMSampleBufferGetSampleAttachmentsArray(buffer, false);
    if (attachments.count && [attachments[0][SCStreamFrameInfoStatus] integerValue] != SCFrameStatusComplete) return;
    NSData *luma = ComputeLumaGrid(pixels);
    double ts = NowMs();
    @synchronized(self) {
        if (!self.active) return;
        CVPixelBufferRetain(pixels);
        if (_latestPixels) CVPixelBufferRelease(_latestPixels);
        _latestPixels = pixels;
        self.latestLumaGrid = luma;
        self.latestFrameAtMs = ts;
        self.frameSequence += 1;
    }
}
- (void)stopSynchronously {
    SCStream *toStop = nil;
    @synchronized(self) {
        self.active = NO;
        toStop = self.stream;
        self.stream = nil;
        if (_latestPixels) { CVPixelBufferRelease(_latestPixels); _latestPixels = NULL; }
        self.latestLumaGrid = nil;
        self.latestFrameAtMs = 0;
        self.frameSequence = 0;
        self.streamError = nil;
        self.pid = 0;
        self.windowId = kCGNullWindowID;
        self.bounds = CGRectZero;
        self.scFrame = CGRectZero;
        self.maxDimension = 0;
    }
    if (!toStop) return;
    __block BOOL stopped = NO;
    [toStop stopCaptureWithCompletionHandler:^(NSError *error) {
        (void)error;
        dispatch_async(dispatch_get_main_queue(), ^{ stopped = YES; });
    }];
    double limit = CFAbsoluteTimeGetCurrent() + 0.35;
    while (!stopped && CFAbsoluteTimeGetCurrent() < limit) {
        [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
    }
}
- (void)stopIfIdle {
    BOOL shouldStop = NO;
    @synchronized(self) {
        if (self.active && self.lastUsedAt > 0 && (CFAbsoluteTimeGetCurrent() - self.lastUsedAt) >= ResidentCaptureIdleTimeoutSec) {
            shouldStop = YES;
        }
    }
    if (shouldStop) [self stopSynchronously];
}
- (NSData *)currentLumaGridWithTimestamp:(double *)outTimestampMs {
    @synchronized(self) {
        if (outTimestampMs) *outTimestampMs = self.latestFrameAtMs;
        return self.latestLumaGrid;
    }
}
- (CVPixelBufferRef)copyLatestFrameWithLuma:(NSData *__autoreleasing *)outLuma timestampMs:(double *)outTs {
    @synchronized(self) {
        if (!_latestPixels) return NULL;
        if (outLuma) *outLuma = self.latestLumaGrid;
        if (outTs) *outTs = self.latestFrameAtMs;
        return CVPixelBufferRetain(_latestPixels);
    }
}
- (BOOL)ensureStreamForPid:(pid_t)pid windowId:(CGWindowID)windowId bounds:(CGRect)bounds maxDimension:(double)maxDimension {
    @synchronized(self) {
        if (self.active && !self.streamError && self.pid == pid && self.windowId == windowId
            && WithinFrameTolerance(self.bounds, bounds, 8, 8, 16, 16)
            && fabs(self.maxDimension - maxDimension) < 1.0 && _latestPixels != NULL) {
            self.lastUsedAt = CFAbsoluteTimeGetCurrent();
            return YES;
        }
    }
    [self stopSynchronously];
    __block BOOL found = NO;
    __block SCShareableContent *content = nil;
    __block NSError *failure = nil;
    [SCShareableContent getShareableContentExcludingDesktopWindows:YES onScreenWindowsOnly:YES completionHandler:^(SCShareableContent *value, NSError *error) {
        dispatch_async(dispatch_get_main_queue(), ^{ content = value; failure = error; found = YES; });
    }];
    WaitUntil(^BOOL { return found; }, 4);
    if (failure || !content) return NO;
    SCWindow *target = nil;
    for (SCWindow *window in content.windows) {
        if (window.windowID == windowId && window.owningApplication.processID == pid) { target = window; break; }
    }
    CGRect frame = target ? target.frame : CGRectZero;
    if (!target || CGRectIsEmpty(frame) || !WithinFrameTolerance(frame, bounds, 8, 8, 16, 16)) {
        Fail(@"Approved capture window changed");
    }
    // Single-window SCContentFilter excludes floating overlays and yield bars (0 self-capture leak).
    SCContentFilter *filter = [[SCContentFilter alloc] initWithDesktopIndependentWindow:target];
    __block double scale = 1.0;
    void (^measureScale)(void) = ^{
        for (NSScreen *screen in NSScreen.screens) {
            if (CGRectIntersectsRect(screen.frame, frame)) scale = fmax(scale, screen.backingScaleFactor);
        }
    };
    if ([NSThread isMainThread]) measureScale();
    else dispatch_sync(dispatch_get_main_queue(), measureScale);
    double pixelWidth = fmax(1.0, frame.size.width * scale);
    double pixelHeight = fmax(1.0, frame.size.height * scale);
    double ratio = fmin(1.0, maxDimension / fmax(pixelWidth, pixelHeight));
    SCStreamConfiguration *configuration = [SCStreamConfiguration new];
    configuration.width = (size_t)fmax(1.0, llround(pixelWidth * ratio));
    configuration.height = (size_t)fmax(1.0, llround(pixelHeight * ratio));
    configuration.pixelFormat = kCVPixelFormatType_32BGRA;
    configuration.showsCursor = NO;
    configuration.minimumFrameInterval = CMTimeMake(1, 30);
    configuration.queueDepth = 2;
    SCStream *stream = [[SCStream alloc] initWithFilter:filter configuration:configuration delegate:self];
    NSError *outputError = nil;
    if (![stream addStreamOutput:self type:SCStreamOutputTypeScreen sampleHandlerQueue:self.sampleQueue error:&outputError]) {
        return NO;
    }
    @synchronized(self) {
        self.stream = stream;
        self.pid = pid;
        self.windowId = windowId;
        self.bounds = bounds;
        self.scFrame = frame;
        self.maxDimension = maxDimension;
        self.streamError = nil;
        self.frameSequence = 0;
        self.lastUsedAt = CFAbsoluteTimeGetCurrent();
        self.active = YES;
    }
    __block BOOL startFailed = NO;
    [stream startCaptureWithCompletionHandler:^(NSError *error) {
        if (error) {
            if ([NSProcessInfo.processInfo.environment[@"KLAUS_COMPUTER_USE_DIAGNOSTICS"] isEqualToString:@"1"]) {
                fprintf(stderr, "resident SCStream start error: %s\n", error.description.UTF8String);
            }
            @synchronized(self) { self.streamError = error; self.active = NO; }
            startFailed = YES;
        }
    }];
    WaitUntil(^BOOL {
        @synchronized(self) { return self.frameSequence > 0 || self.streamError != nil || startFailed; }
    }, 4);
    @synchronized(self) {
        if (self.frameSequence == 0 || self.streamError != nil || !self.active) {
            return NO;
        }
        self.lastUsedAt = CFAbsoluteTimeGetCurrent();
    }
    return YES;
}
@end

static ResidentCapturePool *ResidentPool = nil;
static NSData *LastPreActionLumaGrid = nil;
static NSMutableSet<NSNumber *> *ManualAxAttemptedPids = nil;

// --- Multi-display resident SCStream ring buffer (zero-disk-IO frame pool) ---
static const double ResidentDisplayIdleTimeoutSec = 45.0;
static const double ShareableContentCacheTtlSec = 8.0;

// Count real sample callbacks, including late deliveries after a stop request.
static uint64_t ResidentSampleCount = 0;
@interface ResidentDisplayStream : NSObject <SCStreamOutput, SCStreamDelegate>
@property(nonatomic) CGDirectDisplayID displayId;
@property(nonatomic) CGRect frame;
@property(nonatomic) NSUInteger targetWidth;
@property(nonatomic) NSUInteger targetHeight;
@property(nonatomic) SCStream *stream;
@property(nonatomic) dispatch_queue_t sampleQueue;
@property(nonatomic) uint64_t frameSequence;
@property(nonatomic) double latestFrameAtMs;
@property(nonatomic) double lastUsedAt;
@property(nonatomic) BOOL liveMode;
@property(nonatomic) NSInteger targetFps;
@property(nonatomic) BOOL active;
@property(nonatomic, copy) NSSet<NSNumber *> *excludedWindowIds;
@property(nonatomic) NSError *streamError;
@end

@implementation ResidentDisplayStream {
    CVPixelBufferRef _ring[3];
    NSUInteger _ringHead;
    NSUInteger _ringCount;
}
- (instancetype)initWithDisplayId:(CGDirectDisplayID)displayId {
    self = [super init];
    if (self) {
        _displayId = displayId;
        _sampleQueue = dispatch_queue_create("com.klaus.computer-use.resident-display", DISPATCH_QUEUE_SERIAL);
    }
    return self;
}
- (void)dealloc {
    @synchronized(self) {
        for (NSUInteger i = 0; i < 3; i++) {
            if (_ring[i]) { CVPixelBufferRelease(_ring[i]); _ring[i] = NULL; }
        }
    }
}
- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
    (void)stream;
    @synchronized(self) {
        self.streamError = error;
        self.active = NO;
    }
}
- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)buffer ofType:(SCStreamOutputType)type {
    __atomic_fetch_add(&ResidentSampleCount, 1, __ATOMIC_RELAXED);
    if (type != SCStreamOutputTypeScreen || !CMSampleBufferIsValid(buffer)) return;
    CVPixelBufferRef pixels = CMSampleBufferGetImageBuffer(buffer);
    if (!pixels) return;
    NSArray *attachments = (__bridge NSArray *)CMSampleBufferGetSampleAttachmentsArray(buffer, false);
    if (attachments.count && [attachments[0][SCStreamFrameInfoStatus] integerValue] != SCFrameStatusComplete) return;
    double ts = NowMs();
    @synchronized(self) {
        if (!self.active || stream != self.stream) return;
        // Retain only the single latest IOSurface-backed CVPixelBuffer so SCStream's
        // queueDepth pool (5) always has free buffers and never stalls after frame 3.
        CVPixelBufferRetain(pixels);
        if (_ring[0]) CVPixelBufferRelease(_ring[0]);
        _ring[0] = pixels;
        _ringHead = 0;
        _ringCount = 1;
        self.latestFrameAtMs = ts;
        self.frameSequence += 1;
    }
}
- (CVPixelBufferRef)copyLatestPixelBufferWithSequence:(uint64_t *)seqOut timestampMs:(double *)tsOut {
    @synchronized(self) {
        if (!self.active || _ringCount == 0 || !_ring[_ringHead]) return NULL;
        self.lastUsedAt = CFAbsoluteTimeGetCurrent();
        if (seqOut) *seqOut = self.frameSequence;
        if (tsOut) *tsOut = self.latestFrameAtMs;
        return CVPixelBufferRetain(_ring[_ringHead]);
    }
}
- (void)stopSynchronously {
    SCStream *toStop = nil;
    @synchronized(self) {
        self.active = NO;
        toStop = self.stream;
        self.stream = nil;
        for (NSUInteger i = 0; i < 3; i++) {
            if (_ring[i]) { CVPixelBufferRelease(_ring[i]); _ring[i] = NULL; }
        }
        _ringHead = 0;
        _ringCount = 0;
        self.frameSequence = 0;
        self.latestFrameAtMs = 0;
        self.streamError = nil;
    }
    if (!toStop) return;
    __block BOOL stopped = NO;
    [toStop stopCaptureWithCompletionHandler:^(NSError *error) { (void)error; stopped = YES; }];
    double limit = CFAbsoluteTimeGetCurrent() + 0.35;
    while (!stopped && CFAbsoluteTimeGetCurrent() < limit) {
        [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
    }
}
- (BOOL)ensureRunningForDisplay:(SCDisplay *)display excludingWindows:(NSArray<SCWindow *> *)excluded targetWidth:(NSUInteger)w targetHeight:(NSUInteger)h liveMode:(BOOL)live captureFps:(NSInteger)captureFps {
    NSUInteger clampedW = (w < 64 ? 64 : (w > 3840 ? 3840 : w)) & ~(NSUInteger)1;
    NSUInteger clampedH = (h < 64 ? 64 : (h > 2160 ? 2160 : h)) & ~(NSUInteger)1;
    NSInteger clampedFps = captureFps >= 1 && captureFps <= 120 ? captureFps : (live ? 60 : 2);
    NSMutableSet<NSNumber *> *nextExcludedIds = [NSMutableSet setWithCapacity:excluded.count];
    for (SCWindow *ew in excluded) {
        [nextExcludedIds addObject:@(ew.windowID)];
    }
    SCStream *streamToUpdate = nil;
    BOOL needFpsUpdate = NO;
    BOOL needFilterUpdate = NO;
    @synchronized(self) {
        if (self.active && self.stream && !self.streamError
            && self.targetWidth == clampedW && self.targetHeight == clampedH
            && fabs(self.frame.size.width - display.frame.size.width) < 1.0
            && fabs(self.frame.size.height - display.frame.size.height) < 1.0) {
            self.lastUsedAt = CFAbsoluteTimeGetCurrent();
            NSSet<NSNumber *> *prevExcluded = self.excludedWindowIds ?: [NSSet set];
            needFilterUpdate = ![prevExcluded isEqualToSet:nextExcludedIds];
            needFpsUpdate = (self.targetFps != clampedFps);
            if (!needFilterUpdate && !needFpsUpdate) {
                return YES;
            }
            streamToUpdate = self.stream;
            if (needFpsUpdate) {
                self.targetFps = clampedFps;
                self.liveMode = live;
            }
            if (needFilterUpdate) {
                self.excludedWindowIds = [nextExcludedIds copy];
                // Drop stale ring buffer frame captured before the exclusion filter changed.
                for (NSUInteger i = 0; i < 3; i++) {
                    if (_ring[i]) { CVPixelBufferRelease(_ring[i]); _ring[i] = NULL; }
                }
                _ringHead = 0;
                _ringCount = 0;
            }
        }
    }
    if (streamToUpdate) {
        if (needFilterUpdate) {
            SCContentFilter *nextFilter = [[SCContentFilter alloc] initWithDisplay:display excludingWindows:excluded ?: @[]];
            __block BOOL filterDone = NO;
            [streamToUpdate updateContentFilter:nextFilter completionHandler:^(NSError *error) {
                (void)error;
                filterDone = YES;
            }];
            double filterDeadline = CFAbsoluteTimeGetCurrent() + 0.08;
            while (!filterDone && CFAbsoluteTimeGetCurrent() < filterDeadline) {
                [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.002]];
            }
        }
        if (needFpsUpdate) {
            SCStreamConfiguration *updated = [SCStreamConfiguration new];
            updated.width = clampedW;
            updated.height = clampedH;
            updated.pixelFormat = kCVPixelFormatType_32BGRA;
            updated.showsCursor = NO;
            updated.queueDepth = 5;
            updated.minimumFrameInterval = CMTimeMake(1, (int32_t)clampedFps);
            updated.capturesAudio = NO;
            __block BOOL done = NO;
            [streamToUpdate updateConfiguration:updated completionHandler:^(NSError *error) {
                (void)error;
                done = YES;
            }];
            double deadline = CFAbsoluteTimeGetCurrent() + 0.08;
            while (!done && CFAbsoluteTimeGetCurrent() < deadline) {
                [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.002]];
            }
        }
        return YES;
    }
    for (int attempt = 0; attempt < 2; attempt++) {
        [self stopSynchronously];
        SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:display excludingWindows:excluded ?: @[]];
        SCStreamConfiguration *config = [SCStreamConfiguration new];
        config.width = clampedW;
        config.height = clampedH;
        config.pixelFormat = kCVPixelFormatType_32BGRA;
        config.showsCursor = NO;
        config.queueDepth = 5;
        config.minimumFrameInterval = CMTimeMake(1, (int32_t)clampedFps);
        config.capturesAudio = NO;
        SCStream *stream = [[SCStream alloc] initWithFilter:filter configuration:config delegate:self];
        NSError *outputError = nil;
        if (![stream addStreamOutput:self type:SCStreamOutputTypeScreen sampleHandlerQueue:self.sampleQueue error:&outputError]) {
            return NO;
        }
        @synchronized(self) {
            self.stream = stream;
            self.frame = display.frame;
            self.targetWidth = clampedW;
            self.targetHeight = clampedH;
            self.liveMode = live;
            self.targetFps = clampedFps;
            self.excludedWindowIds = [nextExcludedIds copy];
            self.streamError = nil;
            self.frameSequence = 0;
            self.lastUsedAt = CFAbsoluteTimeGetCurrent();
            self.active = YES;
        }
        __block BOOL startFailed = NO;
        [stream startCaptureWithCompletionHandler:^(NSError *error) {
            if (error) {
                if ([NSProcessInfo.processInfo.environment[@"KLAUS_COMPUTER_USE_DIAGNOSTICS"] isEqualToString:@"1"]) {
                    fprintf(stderr, "resident SCStream start error (attempt %d): %s\n", attempt + 1, error.description.UTF8String);
                }
                @synchronized(self) { self.streamError = error; self.active = NO; }
                startFailed = YES;
            }
        }];
        double waitDeadline = CFAbsoluteTimeGetCurrent() + 1.5;
        while (CFAbsoluteTimeGetCurrent() < waitDeadline) {
            Check();
            BOOL doneWaiting = NO;
            @synchronized(self) {
                doneWaiting = (self.frameSequence > 0 || self.streamError != nil || startFailed);
            }
            if (doneWaiting) break;
            [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.005]];
        }
        BOOL ok = NO;
        @synchronized(self) {
            if (self.frameSequence > 0 && self.streamError == nil && self.active) {
                self.lastUsedAt = CFAbsoluteTimeGetCurrent();
                ok = YES;
            }
        }
        if (ok) return YES;
        [self stopSynchronously];
        if (attempt == 0) {
            [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.06]];
        }
    }
    return NO;
}
@end

@interface ResidentDisplayPool : NSObject
@property(nonatomic) NSMutableDictionary<NSNumber *, ResidentDisplayStream *> *streams;
@property(nonatomic) SCShareableContent *cachedContent;
@property(nonatomic) double cachedContentAt;
@property(nonatomic) NSString *cachedDisplaySignature;
@end

static NSString *ActiveDisplayTopologySignature(void) {
    CGDirectDisplayID ids[16];
    uint32_t count = 0;
    if (CGGetActiveDisplayList(16, ids, &count) != kCGErrorSuccess || count == 0) return @"";
    NSMutableString *sig = [NSMutableString string];
    for (uint32_t i = 0; i < count; i++) {
        CGRect b = CGDisplayBounds(ids[i]);
        [sig appendFormat:@"%u:%.0f,%.0f,%.0fx%.0f;", ids[i], b.origin.x, b.origin.y, b.size.width, b.size.height];
    }
    return sig;
}

@implementation ResidentDisplayPool
- (instancetype)init {
    self = [super init];
    if (self) { _streams = [NSMutableDictionary dictionary]; }
    return self;
}
- (SCShareableContent *)shareableContentAllowingCache:(BOOL)allowCache {
    NSString *sig = ActiveDisplayTopologySignature();
    double now = CFAbsoluteTimeGetCurrent();
    if (allowCache && self.cachedContent && [self.cachedDisplaySignature isEqualToString:sig]
        && (now - self.cachedContentAt) <= ShareableContentCacheTtlSec) {
        return self.cachedContent;
    }
    __block BOOL found = NO;
    __block SCShareableContent *content = nil;
    __block NSError *failure = nil;
    [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:YES completionHandler:^(SCShareableContent *value, NSError *error) {
        dispatch_async(dispatch_get_main_queue(), ^{ content = value; failure = error; found = YES; });
    }];
    WaitUntil(^BOOL { return found; }, 4);
    if (failure || !content || !content.displays.count) Fail(@"ScreenCaptureKit could not enumerate visible displays");
    self.cachedContent = content;
    self.cachedContentAt = CFAbsoluteTimeGetCurrent();
    self.cachedDisplaySignature = sig;
    return content;
}
static void ReleaseCopyBufferCallback(void *info, const void *data, size_t size) {
    (void)data;
    (void)size;
    if (info) CFRelease((CFTypeRef)info);
}
static CGImageRef CreateCGImageFromBGRA32PixelBuffer(CVPixelBufferRef pixels) {
    if (!pixels) return NULL;
    if (CVPixelBufferGetPixelFormatType(pixels) != kCVPixelFormatType_32BGRA) return NULL;
    if (CVPixelBufferLockBaseAddress(pixels, kCVPixelBufferLock_ReadOnly) != kCVReturnSuccess) return NULL;
    CGImageRef image = NULL;
    @try {
        size_t width = CVPixelBufferGetWidth(pixels);
        size_t height = CVPixelBufferGetHeight(pixels);
        size_t srcBytesPerRow = CVPixelBufferGetBytesPerRow(pixels);
        const uint8_t *src = (const uint8_t *)CVPixelBufferGetBaseAddress(pixels);
        if (src && width > 0 && height > 0 && srcBytesPerRow >= width * 4) {
            size_t totalBytes = srcBytesPerRow * height;
            NSMutableData *copied = [NSMutableData dataWithBytes:src length:totalBytes];
            if (copied) {
                CFDataRef cfData = (__bridge_retained CFDataRef)copied;
                CGDataProviderRef provider = CGDataProviderCreateWithData((void *)cfData, CFDataGetBytePtr(cfData), totalBytes, ReleaseCopyBufferCallback);
                if (provider) {
                    CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
                    image = CGImageCreate(width, height, 8, 32, srcBytesPerRow, cs,
                        kCGImageAlphaPremultipliedFirst | kCGBitmapByteOrder32Little,
                        provider, NULL, false, kCGRenderingIntentDefault);
                    CGColorSpaceRelease(cs);
                    CGDataProviderRelease(provider);
                } else {
                    CFRelease(cfData);
                }
            }
        }
    } @finally {
        CVPixelBufferUnlockBaseAddress(pixels, kCVPixelBufferLock_ReadOnly);
    }
    return image;
}
- (void)setTargetFps:(NSInteger)fps forDisplayId:(CGDirectDisplayID)displayId {
    ResidentDisplayStream *entry = self.streams[@(displayId)];
    if (!entry) return;
    NSInteger clampedFps = fps >= 1 && fps <= 120 ? fps : 60;
    SCStream *liveStream = nil;
    NSUInteger w = 0, h = 0;
    @synchronized(entry) {
        if (!entry.active || !entry.stream || entry.streamError || entry.targetFps == clampedFps) return;
        liveStream = entry.stream;
        w = entry.targetWidth;
        h = entry.targetHeight;
        entry.targetFps = clampedFps;
    }
    if (!liveStream || w < 64 || h < 64) return;
    SCStreamConfiguration *updated = [SCStreamConfiguration new];
    updated.width = w;
    updated.height = h;
    updated.pixelFormat = kCVPixelFormatType_32BGRA;
    updated.showsCursor = NO;
    updated.queueDepth = 5;
    updated.minimumFrameInterval = CMTimeMake(1, (int32_t)clampedFps);
    updated.capturesAudio = NO;
    __block BOOL done = NO;
    [liveStream updateConfiguration:updated completionHandler:^(NSError *error) {
        (void)error;
        done = YES;
    }];
    double deadline = CFAbsoluteTimeGetCurrent() + 0.05;
    while (!done && CFAbsoluteTimeGetCurrent() < deadline) {
        [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.001]];
    }
}
- (NSInteger)targetFpsForDisplayId:(CGDirectDisplayID)displayId {
    ResidentDisplayStream *entry = self.streams[@(displayId)];
    if (!entry) return 0;
    @synchronized(entry) { return entry.active ? entry.targetFps : 0; }
}
- (CGImageRef)copyImageForDisplay:(SCDisplay *)display
                 excludingWindows:(NSArray<SCWindow *> *)excluded
                      targetWidth:(double)capW
                     targetHeight:(double)capH
                      waitAfterMs:(double)waitAfterMs
                         liveMode:(BOOL)live
                       captureFps:(NSInteger)captureFps
                     usedResident:(BOOL *)usedResidentOut
                    frameSequence:(uint64_t *)seqOut
                       frameAgeMs:(double *)ageOut {
    NSNumber *key = @(display.displayID);
    ResidentDisplayStream *entry = self.streams[key];
    if (!entry) {
        entry = [[ResidentDisplayStream alloc] initWithDisplayId:display.displayID];
        self.streams[key] = entry;
    }
    NSUInteger w = (NSUInteger)fmax(64.0, fmin(2560.0, round(capW)));
    NSUInteger h = (NSUInteger)fmax(64.0, fmin(1600.0, round(capH)));
    BOOL hadWarmStream = entry.active && entry.frameSequence > 0;
    if (![entry ensureRunningForDisplay:display excludingWindows:excluded targetWidth:w targetHeight:h liveMode:live captureFps:captureFps]) {
        if (usedResidentOut) *usedResidentOut = NO;
        return NULL;
    }
    if (waitAfterMs > 0) {
        double deadline = CFAbsoluteTimeGetCurrent() + 0.036;
        while (CFAbsoluteTimeGetCurrent() < deadline) {
            uint64_t s = 0; double ts = 0;
            CVPixelBufferRef probe = [entry copyLatestPixelBufferWithSequence:&s timestampMs:&ts];
            if (probe) CVPixelBufferRelease(probe);
            if (ts >= waitAfterMs) break;
            HighResSleepSeconds(0.0005);
        }
    }
    uint64_t seq = 0;
    double ts = 0;
    CVPixelBufferRef pixels = [entry copyLatestPixelBufferWithSequence:&seq timestampMs:&ts];
    if (!pixels) {
        if (usedResidentOut) *usedResidentOut = NO;
        return NULL;
    }
    @try {
        CGImageRef img = CreateCGImageFromBGRA32PixelBuffer(pixels);
        if (!img) {
            CIImage *ci = [CIImage imageWithCVPixelBuffer:pixels];
            img = [SharedCIContext() createCGImage:ci fromRect:ci.extent];
        }
        if (!img) {
            if (usedResidentOut) *usedResidentOut = NO;
            return NULL;
        }
        if (usedResidentOut) *usedResidentOut = hadWarmStream;
        if (seqOut) *seqOut = seq;
        if (ageOut) *ageOut = ts > 0 ? fmax(0.0, NowMs() - ts) : 0.0;
        return img;
    } @finally {
        CVPixelBufferRelease(pixels);
    }
}
- (uint64_t)latestSequenceForDisplayId:(CGDirectDisplayID)displayId {
    ResidentDisplayStream *entry = self.streams[@(displayId)];
    if (!entry) entry = self.streams.allValues.firstObject;
    if (!entry) return 0;
    uint64_t seq = 0;
    CVPixelBufferRef pb = [entry copyLatestPixelBufferWithSequence:&seq timestampMs:NULL];
    if (pb) CVPixelBufferRelease(pb);
    return seq;
}
- (CVPixelBufferRef)copyLatestPixelBufferForDisplayId:(CGDirectDisplayID)displayId {
    ResidentDisplayStream *entry = self.streams[@(displayId)];
    if (!entry) entry = self.streams.allValues.firstObject;
    if (!entry) return NULL;
    return [entry copyLatestPixelBufferWithSequence:NULL timestampMs:NULL];
}
- (void)stopIfIdle {
    double now = CFAbsoluteTimeGetCurrent();
    NSMutableArray<NSNumber *> *expired = [NSMutableArray array];
    for (NSNumber *key in self.streams) {
        ResidentDisplayStream *entry = self.streams[key];
        if (entry.active && entry.lastUsedAt > 0 && (now - entry.lastUsedAt) >= ResidentDisplayIdleTimeoutSec) {
            [entry stopSynchronously];
            [expired addObject:key];
        }
    }
    for (NSNumber *key in expired) [self.streams removeObjectForKey:key];
}
- (void)stopAll {
    for (ResidentDisplayStream *entry in self.streams.allValues) [entry stopSynchronously];
    [self.streams removeAllObjects];
    self.cachedContent = nil;
    self.cachedContentAt = 0;
    self.cachedDisplaySignature = nil;
}
@end

static ResidentDisplayPool *DisplayPool = nil;
static uint32_t LastObservedPointerDisplayId = 0;
static uint64_t LastDeliveredDesktopFrameSeq = 0;

// --- Reference-counted AXEnablementAssertionPool + AXObserver incremental cache + 9-step AX compression ---
static NSMutableDictionary<NSNumber *, NSNumber *> *ActiveAxAssertionPids = nil;
static NSMutableDictionary<NSNumber *, NSDictionary *> *AxRevisionCacheByPid = nil;
static uint64_t GlobalAxRevisionCounter = 0;

@interface AxPidObserverEntry : NSObject
@property(nonatomic) pid_t pid;
@property(nonatomic) AXObserverRef observer;
@property(nonatomic) BOOL dirty;
@property(nonatomic) uint64_t changeCount;
@end
@implementation AxPidObserverEntry
- (void)dealloc {
    if (_observer) {
        CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(_observer), kCFRunLoopDefaultMode);
        CFRelease(_observer);
        _observer = NULL;
    }
}
@end

static NSMutableDictionary<NSNumber *, AxPidObserverEntry *> *AxObserversByPid = nil;

static void AxObserverCallback(AXObserverRef observer, AXUIElementRef element, CFStringRef notification, void *refcon) {
    (void)observer; (void)element; (void)notification;
    AxPidObserverEntry *entry = (__bridge AxPidObserverEntry *)refcon;
    if (!entry) return;
    entry.dirty = YES;
    entry.changeCount += 1;
}

static void EnsureAxObserverForPid(pid_t pid, AXUIElementRef appRef) {
    if (pid <= 0 || !appRef) return;
    if (!AxObserversByPid) AxObserversByPid = [NSMutableDictionary dictionary];
    NSNumber *key = @(pid);
    if (AxObserversByPid[key]) return;
    AXObserverRef obs = NULL;
    if (AXObserverCreate(pid, AxObserverCallback, &obs) != kAXErrorSuccess || !obs) return;
    AxPidObserverEntry *entry = [AxPidObserverEntry new];
    entry.pid = pid;
    entry.observer = obs;
    NSArray *notes = @[
        (__bridge NSString *)kAXFocusedUIElementChangedNotification,
        (__bridge NSString *)kAXValueChangedNotification,
        (__bridge NSString *)kAXTitleChangedNotification,
        (__bridge NSString *)kAXCreatedNotification,
        (__bridge NSString *)kAXUIElementDestroyedNotification,
        (__bridge NSString *)kAXLayoutChangedNotification,
        (__bridge NSString *)kAXSelectedChildrenChangedNotification,
        (__bridge NSString *)kAXWindowResizedNotification,
        (__bridge NSString *)kAXWindowMovedNotification,
    ];
    for (NSString *note in notes) {
        AXObserverAddNotification(obs, appRef, (__bridge CFStringRef)note, (__bridge void *)entry);
    }
    CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(obs), kCFRunLoopDefaultMode);
    AxObserversByPid[key] = entry;
}

static void AcquireAxEnablementAssertion(pid_t pid, AXUIElementRef appRef) {
    if (pid <= 0 || !appRef) return;
    if (!ActiveAxAssertionPids) ActiveAxAssertionPids = [NSMutableDictionary dictionary];
    if (!ManualAxAttemptedPids) ManualAxAttemptedPids = [NSMutableSet set];
    NSNumber *pidKey = @(pid);
    if (![ManualAxAttemptedPids containsObject:pidKey]) {
        id manual = CopyAttribute(appRef, CFSTR("AXManualAccessibility"));
        id enhCur = CopyAttribute(appRef, CFSTR("AXEnhancedUserInterface"));
        BOOL manualAlready = [manual isKindOfClass:NSNumber.class] && [manual boolValue];
        BOOL enhAlready = [enhCur isKindOfClass:NSNumber.class] && [enhCur boolValue];
        NSInteger mode = 0;
        if (!manualAlready) {
            if (AXUIElementSetAttributeValue(appRef, CFSTR("AXManualAccessibility"), kCFBooleanTrue) == kAXErrorSuccess) {
                mode |= 1;
            }
        }
        // Chromium-family browsers require AXEnhancedUserInterface to expose AXWebArea DOM trees.
        if (!enhAlready) {
            if (AXUIElementSetAttributeValue(appRef, CFSTR("AXEnhancedUserInterface"), kCFBooleanTrue) == kAXErrorSuccess) {
                mode |= 2;
            }
        }
        ActiveAxAssertionPids[pidKey] = @(mode);
        if (mode != 0) {
            double readyUntil = CFAbsoluteTimeGetCurrent() + 0.3;
            for (;;) {
                id readyM = (mode & 1) ? CopyAttribute(appRef, CFSTR("AXManualAccessibility")) : @YES;
                id readyE = (mode & 2) ? CopyAttribute(appRef, CFSTR("AXEnhancedUserInterface")) : @YES;
                BOOL okM = [readyM isKindOfClass:NSNumber.class] && [readyM boolValue];
                BOOL okE = [readyE isKindOfClass:NSNumber.class] && [readyE boolValue];
                if (okM && okE) break;
                if (CFAbsoluteTimeGetCurrent() >= readyUntil) break;
                Pause(0.04);
            }
        }
        [ManualAxAttemptedPids addObject:pidKey];
    }
    EnsureAxObserverForPid(pid, appRef);
}

static BOOL IsVoiceOverActive(void) {
    Boolean exists = false;
    Boolean active = CFPreferencesGetAppBooleanValue(CFSTR("voiceOverOnOffKey"), CFSTR("com.apple.universalaccess"), &exists);
    return exists && active;
}

static NSDictionary *AppSpecificAxProfile(NSString *bundleId) {
    if ([bundleId isEqualToString:@"company.thebrowser.Browser"]) {
        return @{
            @"family": @"arc",
            @"requiresEnhancedUI": @YES,
            @"tabContainer": @"AXOutline",
            @"webContentRole": @"AXWebArea",
            @"maxRawNodes": @2200,
            @"priorityRoles": @[@"AXOutline", @"AXRow", @"AXWebArea", @"AXLink", @"AXButton", @"AXTextField"],
            @"extractWebMarkdown": @YES,
        };
    }
    if ([bundleId isEqualToString:@"company.thebrowser.dia"]) {
        return @{
            @"family": @"dia",
            @"requiresEnhancedUI": @YES,
            @"tabContainer": @"AXTabGroup",
            @"webContentRole": @"AXWebArea",
            @"maxRawNodes": @2200,
            @"priorityRoles": @[@"AXTabGroup", @"AXWebArea", @"AXLink", @"AXButton", @"AXTextField"],
            @"extractWebMarkdown": @YES,
        };
    }
    if ([bundleId isEqualToString:@"com.spotify.client"]) {
        return @{
            @"family": @"spotify",
            @"requiresEnhancedUI": @YES,
            @"webContentRole": @"AXWebArea",
            @"playerControls": @[@"Play", @"Pause", @"Next", @"Previous"],
            @"maxRawNodes": @1400,
            @"priorityRoles": @[@"AXButton", @"AXSlider", @"AXWebArea", @"AXRow", @"AXStaticText"],
            @"extractWebMarkdown": @YES,
        };
    }
    if ([bundleId isEqualToString:@"com.microsoft.Excel"]) {
        return @{
            @"family": @"excel",
            @"requiresEnhancedUI": @NO,
            @"gridRole": @"AXTable",
            @"formulaBarRole": @"AXTextArea",
            @"maxRawNodes": @2400,
            @"priorityRoles": @[@"AXTable", @"AXCell", @"AXRow", @"AXColumn", @"AXTextArea", @"AXTextField"],
            @"extractWebMarkdown": @NO,
        };
    }
    if ([bundleId isEqualToString:@"com.google.Chrome"] || [bundleId isEqualToString:@"com.apple.Safari"]
        || [bundleId isEqualToString:@"com.brave.Browser"] || [bundleId isEqualToString:@"com.microsoft.edgemac"]) {
        return @{
            @"family": @"browser",
            @"requiresEnhancedUI": @YES,
            @"webContentRole": @"AXWebArea",
            @"maxRawNodes": @2000,
            @"priorityRoles": @[@"AXWebArea", @"AXLink", @"AXButton", @"AXTextField", @"AXHeading"],
            @"extractWebMarkdown": @YES,
        };
    }
    return @{
        @"family": @"standard",
        @"requiresEnhancedUI": @NO,
        @"maxRawNodes": @1600,
        @"priorityRoles": @[],
        @"extractWebMarkdown": @NO,
    };
}

static NSString *ExtractWebAreaMarkdown(NSArray<NSDictionary *> *nodes) {
    NSMutableArray<NSString *> *lines = [NSMutableArray array];
    NSUInteger charCount = 0;
    for (NSDictionary *n in nodes) {
        if (charCount > 4000) break;
        NSString *role = Text(n[@"role"]);
        NSString *md = Text(n[@"markdown"]);
        if (md.length) {
            [lines addObject:md];
            charCount += md.length + 1;
            continue;
        }
        NSString *text = Text(n[@"value"]).length ? Text(n[@"value"]) : (Text(n[@"title"]).length ? Text(n[@"title"]) : Text(n[@"label"]));
        if (!text.length) continue;
        if ([role isEqualToString:@"AXHeading"]) {
            NSString *line = [NSString stringWithFormat:@"## %@", text];
            [lines addObject:line];
            charCount += line.length + 1;
        } else if ([role isEqualToString:@"AXStaticText"] || [role isEqualToString:@"AXButton"]) {
            [lines addObject:text];
            charCount += text.length + 1;
        }
    }
    return [lines componentsJoinedByString:@"\n"];
}

static NSUInteger ReleaseAllAxEnablementAssertions(void) {
    NSUInteger released = 0;
    BOOL voiceOverOn = IsVoiceOverActive();
    if (ActiveAxAssertionPids) {
        for (NSNumber *pidKey in ActiveAxAssertionPids.allKeys) {
            NSInteger mode = [ActiveAxAssertionPids[pidKey] integerValue];
            pid_t pid = (pid_t)[pidKey intValue];
            if (mode > 0 && pid > 0) {
                AXUIElementRef appRef = AXUIElementCreateApplication(pid);
                if (appRef) {
                    AXUIElementSetMessagingTimeout(appRef, 0.15);
                    if (mode & 1) AXUIElementSetAttributeValue(appRef, CFSTR("AXManualAccessibility"), kCFBooleanFalse);
                    // Preserve AXEnhancedUserInterface if VoiceOver is running so we never disrupt assistive technology.
                    if ((mode & 2) && !voiceOverOn) AXUIElementSetAttributeValue(appRef, CFSTR("AXEnhancedUserInterface"), kCFBooleanFalse);
                    CFRelease(appRef);
                    released++;
                }
            }
        }
        [ActiveAxAssertionPids removeAllObjects];
    }
    [ManualAxAttemptedPids removeAllObjects];
    [AxObserversByPid removeAllObjects];
    [AxRevisionCacheByPid removeAllObjects];
    return released;
}

static NSString *ShortenTrackingUrl(NSString *rawUrl) {
    if (!rawUrl.length) return @"";
    NSURLComponents *comps = [NSURLComponents componentsWithString:rawUrl];
    if (comps && comps.queryItems.count) {
        NSMutableArray<NSURLQueryItem *> *kept = [NSMutableArray array];
        for (NSURLQueryItem *item in comps.queryItems) {
            NSString *k = item.name.lowercaseString;
            if ([k hasPrefix:@"utm_"] || [k isEqualToString:@"fbclid"] || [k isEqualToString:@"gclid"]
                || [k hasPrefix:@"mc_"] || [k isEqualToString:@"spm"] || [k isEqualToString:@"ref_src"]) {
                continue;
            }
            [kept addObject:item];
        }
        comps.queryItems = kept.count ? kept : nil;
        NSString *cleaned = comps.string;
        if (cleaned.length) rawUrl = cleaned;
    }
    if (rawUrl.length > 120) return [[rawUrl substringToIndex:117] stringByAppendingString:@"..."];
    return rawUrl;
}

static BOOL IsInteractiveAxRole(NSString *role) {
    static NSSet<NSString *> *interactive = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        interactive = [NSSet setWithArray:@[
            @"AXButton", @"AXLink", @"AXTextField", @"AXTextArea", @"AXComboBox",
            @"AXCheckBox", @"AXRadioButton", @"AXPopUpButton", @"AXMenuButton",
            @"AXMenuItem", @"AXTab", @"AXSlider", @"AXSwitch", @"AXSearchField",
            @"AXDisclosureTriangle", @"AXIncrementor", @"AXCell", @"AXRow",
        ]];
    });
    return [interactive containsObject:role ?: @""];
}

// 9-step AX tree compression pipeline returning compact nodes + compression metrics.
static NSArray<NSDictionary *> *CompressAxTreeNodes(NSArray<NSDictionary *> *rawNodes, NSDictionary **statsOut) {
    NSUInteger rawCount = rawNodes.count;
    NSMutableArray<NSMutableDictionary *> *stage = [NSMutableArray arrayWithCapacity:rawCount];
    NSSet<NSString *> *decorativeRoles = [NSSet setWithArray:@[
        @"AXScrollBar", @"AXSplitter", @"AXSeparator", @"AXRuler", @"AXGrowArea", @"AXValueIndicator",
        @"AXMatte", @"AXHandle", @"AXListMarker", @"AXRelevanceIndicator", @"AXBusyIndicator",
    ]];
    NSSet<NSString *> *containerRoles = [NSSet setWithArray:@[
        @"AXGroup", @"AXGenericElement", @"AXUnknown", @"AXLayoutArea", @"AXSplitGroup",
        @"AXScrollArea", @"AXToolbar", @"AXWebArea", @"AXSection", @"AXList", @"AXListItem",
        @"AXTable", @"AXOutline", @"AXColumn", @"AXBrowser", @"AXMenuBar", @"AXMenu",
        @"AXHeading", @"AXLandmarkRegion", @"AXLandmarkMain", @"AXLandmarkNavigation",
    ]];
    NSString *prevStaticText = nil;
    NSString *prevNodeText = nil;
    NSUInteger rawBytes = 0;

    for (NSDictionary *raw in rawNodes) {
        NSData *rawJson = [NSJSONSerialization dataWithJSONObject:raw options:0 error:nil];
        rawBytes += rawJson.length;
        NSString *role = Text(raw[@"role"]);
        NSArray *actions = [raw[@"actions"] isKindOfClass:NSArray.class] ? raw[@"actions"] : @[];
        // Step 7: strip decorative scrollbars/splitters/rulers/markers/unlabeled images/separators.
        if ([decorativeRoles containsObject:role] && !actions.count) continue;
        NSString *title = [Text(raw[@"title"]) stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
        NSString *label = [Text(raw[@"label"]) stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
        NSString *desc = [Text(raw[@"description"]) stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
        NSString *val = [Text(raw[@"value"]) stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
        NSString *ident = Text(raw[@"identifier"]);
        NSString *url = ShortenTrackingUrl(Text(raw[@"url"]));
        // Ignore boilerplate container role descriptions that carry zero user-facing text.
        NSSet<NSString *> *genericDescriptions = [NSSet setWithArray:@[
            @"group", @"generic", @"section", @"container", @"text", @"web area", @"content", @"region",
        ]];
        BOOL hasMeaningfulDesc = desc.length > 0 && ![genericDescriptions containsObject:desc.lowercaseString];
        BOOL hasOnlyPassiveActions = YES;
        for (id act in actions) {
            NSString *rawAct = [act isKindOfClass:NSDictionary.class] ? Text(((NSDictionary *)act)[@"raw"]) : Text(act);
            if (![rawAct isEqualToString:@"AXShowMenu"] && ![rawAct isEqualToString:@"AXScrollToVisible"] && ![rawAct isEqualToString:@"AXShowAlternateUI"]) {
                hasOnlyPassiveActions = NO;
                break;
            }
        }
        BOOL effectiveInteractive = IsInteractiveAxRole(role) || (actions.count > 0 && !hasOnlyPassiveActions);
        if (([role isEqualToString:@"AXImage"] || [role isEqualToString:@"AXMenuItem"] || [role isEqualToString:@"AXMenuBarItem"])
            && !title.length && !label.length && !hasMeaningfulDesc && !val.length) continue;
        // Step 1: prune zero-size or tiny non-interactive nodes.
        NSDictionary *bounds = [raw[@"bounds"] isKindOfClass:NSDictionary.class] ? raw[@"bounds"] : nil;
        if (!effectiveInteractive && bounds) {
            double bw = [bounds[@"width"] doubleValue], bh = [bounds[@"height"] doubleValue];
            if (bw <= 1.0 || bh <= 1.0) continue;
        }
        // Step 2: prune empty structural containers and unlabeled non-interactive wrappers;
        // on dense web trees (>300 nodes), also prune non-interactive generic region/group wrappers.
        if ([containerRoles containsObject:role] && !effectiveInteractive) {
            if (!title.length && !label.length && !hasMeaningfulDesc && !val.length) continue;
            if (rawCount >= 300 && ([role isEqualToString:@"AXGroup"] || [role isEqualToString:@"AXGenericElement"] || [role isEqualToString:@"AXHeading"] || [role isEqualToString:@"AXSection"] || [role isEqualToString:@"AXLandmarkRegion"])) {
                continue;
            }
        }
        // Step 4: hoist child AXStaticText into preceding parent AXLink/AXButton/AXHeading and merge adjacent static text.
        NSString *sig = val.length ? val : (title.length ? title : (label.length ? label : (hasMeaningfulDesc ? desc : @"")));
        if ([role isEqualToString:@"AXStaticText"]) {
            if (!sig.length) continue;
            NSMutableDictionary *prevOut = stage.lastObject;
            NSString *prevPath = prevOut ? Text(prevOut[@"path"]) : @"";
            NSString *curPath = Text(raw[@"path"]);
            NSString *prevRole = prevOut ? Text(prevOut[@"role"]) : @"";
            if (prevOut && prevPath.length && [curPath hasPrefix:[prevPath stringByAppendingString:@"."]]
                && ([prevRole isEqualToString:@"AXLink"] || [prevRole isEqualToString:@"AXButton"] || [prevRole isEqualToString:@"AXMenuItem"] || [prevRole isEqualToString:@"AXHeading"])) {
                if (!Text(prevOut[@"title"]).length && !Text(prevOut[@"value"]).length) {
                    prevOut[@"title"] = sig;
                }
                prevNodeText = sig;
                continue;
            }
            if ((prevStaticText && [prevStaticText isEqualToString:sig]) || (prevNodeText && [prevNodeText isEqualToString:sig])) continue;
            // Also skip static text that is a strict substring of the immediately preceding link/button label.
            if (prevNodeText && prevNodeText.length >= sig.length && [prevNodeText rangeOfString:sig].location != NSNotFound) continue;
            if (prevOut && [prevOut[@"role"] isEqualToString:@"AXStaticText"]) {
                NSRange prevDot = [prevPath rangeOfString:@"." options:NSBackwardsSearch];
                NSRange curDot = [curPath rangeOfString:@"." options:NSBackwardsSearch];
                NSString *prevParent = prevDot.location != NSNotFound ? [prevPath substringToIndex:prevDot.location] : prevPath;
                NSString *curParent = curDot.location != NSNotFound ? [curPath substringToIndex:curDot.location] : curPath;
                NSRange prevGrand = [prevParent rangeOfString:@"." options:NSBackwardsSearch];
                NSRange curGrand = [curParent rangeOfString:@"." options:NSBackwardsSearch];
                NSString *prevAncestor = prevGrand.location != NSNotFound ? [prevParent substringToIndex:prevGrand.location] : prevParent;
                NSString *curAncestor = curGrand.location != NSNotFound ? [curParent substringToIndex:curGrand.location] : curParent;
                NSString *prevVal = Text(prevOut[@"value"]).length ? Text(prevOut[@"value"]) : Text(prevOut[@"title"]);
                if (([prevParent isEqualToString:curParent] || (rawCount >= 300 && [prevAncestor isEqualToString:curAncestor]))
                    && prevVal.length + sig.length + 3 <= 220) {
                    NSString *merged = [NSString stringWithFormat:@"%@ · %@", prevVal, sig];
                    if (prevOut[@"value"]) prevOut[@"value"] = merged;
                    else prevOut[@"title"] = merged;
                    prevStaticText = merged;
                    prevNodeText = merged;
                    continue;
                }
            }
            prevStaticText = sig;
        } else {
            prevStaticText = nil;
        }
        if (sig.length) prevNodeText = sig;
        NSMutableDictionary *copy = [NSMutableDictionary dictionary];
        if (rawCount < 300) {
            copy[@"index"] = raw[@"index"] ?: @"0";
            copy[@"path"] = raw[@"path"] ?: @"";
            copy[@"depth"] = raw[@"depth"] ?: @0;
            if (actions.count) copy[@"actions"] = actions;
        } else {
            // Dense web trees (>300 nodes): keep compact path + only active actions to maximize byte compression.
            copy[@"path"] = raw[@"path"] ?: @"";
            if (!hasOnlyPassiveActions && actions.count) copy[@"actions"] = actions;
        }
        if ([raw[@"settable"] boolValue]) copy[@"settable"] = @YES;
        if (role.length) copy[@"role"] = role;
        if (title.length) copy[@"title"] = title;
        if (label.length && ![label isEqualToString:title]) copy[@"label"] = label;
        if (hasMeaningfulDesc && ![desc isEqualToString:title] && ![desc isEqualToString:label]) copy[@"description"] = desc;
        if (val.length && ![val isEqualToString:title]) copy[@"value"] = val;
        if (ident.length && effectiveInteractive && rawCount < 300) copy[@"identifier"] = ident;
        if (bounds && (effectiveInteractive || rawCount < 300)) copy[@"bounds"] = bounds;
        if (raw[@"enabled"] != nil && ![raw[@"enabled"] boolValue]) copy[@"enabled"] = @NO;
        if ([raw[@"focused"] boolValue]) copy[@"focused"] = @YES;
        // Step 5 & 6: fold link URL as compact Markdown [text](url) with shortened tracking params.
        if (url.length) {
            copy[@"url"] = url;
            if ([role isEqualToString:@"AXLink"]) {
                NSString *linkText = title.length ? title : (label.length ? label : (val.length ? val : url));
                copy[@"markdown"] = [NSString stringWithFormat:@"[%@](%@)", linkText, url];
            }
        }
        [stage addObject:copy];
    }

    // Step 3 & 8: collapse redundant single-child wrappers and merge adjacent static label + unlabeled control.
    NSMutableArray<NSDictionary *> *merged = [NSMutableArray arrayWithCapacity:stage.count];
    for (NSUInteger i = 0; i < stage.count; i++) {
        NSMutableDictionary *cur = stage[i];
        if (i + 1 < stage.count && [Text(cur[@"role"]) isEqualToString:@"AXStaticText"]) {
            NSMutableDictionary *next = stage[i + 1];
            NSString *nextRole = Text(next[@"role"]);
            BOOL nextUnlabeledControl = IsInteractiveAxRole(nextRole)
                && !Text(next[@"title"]).length && !Text(next[@"label"]).length && !Text(next[@"description"]).length;
            if (nextUnlabeledControl) {
                NSString *lbl = Text(cur[@"value"]).length ? Text(cur[@"value"]) : Text(cur[@"title"]);
                if (lbl.length) {
                    next[@"label"] = lbl;
                    continue;
                }
            }
        }
        // Step 9: assign compact sequential ref e1..eN.
        cur[@"ref"] = [NSString stringWithFormat:@"e%lu", (unsigned long)(merged.count + 1)];
        [merged addObject:cur];
    }

    NSUInteger compressedCount = merged.count;
    NSUInteger compressedBytes = 0;
    for (NSDictionary *n in merged) {
        NSData *j = [NSJSONSerialization dataWithJSONObject:n options:0 error:nil];
        compressedBytes += j.length;
    }
    double ratio = rawCount > 0 ? (double)compressedCount / (double)rawCount : 1.0;
    double byteRatio = rawBytes > 0 ? (double)compressedBytes / (double)rawBytes : 1.0;
    if (statsOut) {
        *statsOut = @{
            @"rawNodeCount": @(rawCount),
            @"compressedNodeCount": @(compressedCount),
            @"removedCount": @(rawCount >= compressedCount ? (rawCount - compressedCount) : 0),
            @"compressionRatio": @(round(ratio * 1000.0) / 1000.0),
            @"rawBytes": @(rawBytes),
            @"compressedBytes": @(compressedBytes),
            @"byteCompressionRatio": @(round(byteRatio * 1000.0) / 1000.0),
        };
    }
    return merged;
}

static NSDictionary *ComputeAxIncrementalDiff(pid_t pid, NSArray<NSDictionary *> *nodes, uint64_t *revisionOut) {
    if (!AxRevisionCacheByPid) AxRevisionCacheByPid = [NSMutableDictionary dictionary];
    NSNumber *key = @(pid);
    NSDictionary *prev = AxRevisionCacheByPid[key];
    NSMutableDictionary<NSString *, NSDictionary *> *currentByPath = [NSMutableDictionary dictionaryWithCapacity:nodes.count];
    for (NSDictionary *n in nodes) {
        NSString *p = Text(n[@"path"]);
        if (p.length) currentByPath[p] = n;
    }
    NSDictionary<NSString *, NSDictionary *> *prevByPath = prev[@"byPath"];
    AxPidObserverEntry *obs = AxObserversByPid[key];
    if (obs) obs.dirty = NO;

    if (!prevByPath) {
        GlobalAxRevisionCounter += 1;
        AxRevisionCacheByPid[key] = @{@"revision": @(GlobalAxRevisionCounter), @"byPath": currentByPath, @"nodes": nodes};
        if (revisionOut) *revisionOut = GlobalAxRevisionCounter;
        return @{
            @"revision": @(GlobalAxRevisionCounter),
            @"incremental": @NO,
            @"cacheHit": @NO,
            @"changedCount": @(nodes.count),
            @"removedCount": @0,
        };
    }
    NSMutableArray<NSDictionary *> *changed = [NSMutableArray array];
    NSMutableArray<NSString *> *removed = [NSMutableArray array];
    for (NSDictionary *n in nodes) {
        NSString *p = Text(n[@"path"]);
        NSDictionary *old = prevByPath[p];
        if (!old || ![old isEqualToDictionary:n]) [changed addObject:n];
    }
    for (NSString *oldPath in prevByPath) {
        if (!currentByPath[oldPath]) [removed addObject:oldPath];
    }
    uint64_t rev = [prev[@"revision"] unsignedLongLongValue];
    if (changed.count || removed.count) {
        GlobalAxRevisionCounter += 1;
        rev = GlobalAxRevisionCounter;
        AxRevisionCacheByPid[key] = @{@"revision": @(rev), @"byPath": currentByPath, @"nodes": nodes};
    }
    if (revisionOut) *revisionOut = rev;
    return @{
        @"revision": @(rev),
        @"incremental": @YES,
        @"cacheHit": @NO,
        @"changedCount": @(changed.count),
        @"removedCount": @(removed.count),
        @"changedNodes": changed,
        @"removedPaths": removed,
    };
}

// --- SystemCursor isolation, pointer event passthrough, IOHID pointer backend ---
typedef int (*CGSDefaultConnectionFn)(void);
typedef CGError (*CGSSetConnectionPropertyFn)(int cid, int targetCid, CFStringRef key, CFTypeRef value);
static BOOL CursorCurrentlyIsolated = NO;
static CFMachPortRef CursorIsolationTap = NULL;
static CFRunLoopSourceRef CursorIsolationSource = NULL;
static NSObject *StdoutWriteLock = nil;
static BOOL WriteFramedJson(NSDictionary *payload);

static CGEventRef CursorIsolationTapCallback(CGEventTapProxy proxy, CGEventType type, CGEventRef event, void *context) {
    (void)proxy; (void)context;
    if (type == kCGEventTapDisabledByTimeout && CursorIsolationTap) {
        CGEventTapEnable(CursorIsolationTap, true);
        return event;
    }
    // Always let our own stamped synthetic events pass through undisturbed.
    if (CGEventGetIntegerValueField(event, kCGEventSourceUserData) == 0x4b4c4155) {
        return event;
    }
    // Suppress minor physical mouse-move jitter during an active native batch so
    // the user's hand resting on the trackpad does not fight synthetic pointer targets.
    if (type == kCGEventMouseMoved) {
        return NULL;
    }
    return event;
}

static void SetSystemCursorIsolated(BOOL isolated) {
    if (isolated == CursorCurrentlyIsolated) return;
    static CGSDefaultConnectionFn cgsDefaultConn = NULL;
    static CGSSetConnectionPropertyFn cgsSetProp = NULL;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        void *handle = dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", RTLD_LAZY);
        if (handle) {
            cgsDefaultConn = (CGSDefaultConnectionFn)dlsym(handle, "_CGSDefaultConnection");
            cgsSetProp = (CGSSetConnectionPropertyFn)dlsym(handle, "CGSSetConnectionProperty");
        }
    });
    if (cgsDefaultConn && cgsSetProp) {
        int cid = cgsDefaultConn();
        cgsSetProp(cid, cid, CFSTR("SetsCursorInBackground"), kCFBooleanTrue);
    }
    if (isolated) {
        CGDisplayHideCursor(kCGDirectMainDisplay);
        if (!CursorIsolationTap) {
            CGEventMask mask = CGEventMaskBit(kCGEventMouseMoved);
            CFMachPortRef tap = CGEventTapCreate(kCGHIDEventTap, kCGHeadInsertEventTap, kCGEventTapOptionDefault, mask, CursorIsolationTapCallback, NULL);
            if (tap) {
                CFRunLoopSourceRef src = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0);
                CFRunLoopAddSource(CFRunLoopGetMain(), src, kCFRunLoopCommonModes);
                CGEventTapEnable(tap, true);
                CursorIsolationTap = tap;
                CursorIsolationSource = src;
            }
        }
        CursorCurrentlyIsolated = YES;
    } else {
        if (CursorIsolationTap) {
            CGEventTapEnable(CursorIsolationTap, false);
            if (CursorIsolationSource) {
                CFRunLoopRemoveSource(CFRunLoopGetMain(), CursorIsolationSource, kCFRunLoopCommonModes);
                CFRelease(CursorIsolationSource);
                CursorIsolationSource = NULL;
            }
            CFMachPortInvalidate(CursorIsolationTap);
            CFRelease(CursorIsolationTap);
            CursorIsolationTap = NULL;
        }
        CGDisplayShowCursor(kCGDirectMainDisplay);
        CursorCurrentlyIsolated = NO;
    }
}

// Older hosts can still query this capability. Text belongs exclusively to
// the focused AppKit input client. A hidden or resigned panel must never
// start capturing the next application's physical keys.
static NSDictionary *SetVirtualInputRoutingRpc(NSDictionary *args) {
    (void)args;
    return @{
        @"enabled": @NO,
        @"tapActive": @NO,
        @"nativeOverlayActive": @(KlausOverlayIsIslandVisible()),
        @"inputFocused": @(KlausOverlayIsInputFocused()),
        @"swallowsExternalKeys": @NO,
        @"reason": @"native_text_input",
    };
}

static CFMachPortRef CompanionGestureTap = NULL;
static CFRunLoopSourceRef CompanionGestureSource = NULL;
static BOOL CompanionGestureTapEnabled = NO;
static BOOL CompanionOptionSpaceDown = NO;
static BOOL CompanionPttActive = NO;
static double CompanionOptionSpaceDownAt = 0.0;
static double CompanionLastTapUpAt = 0.0;
static dispatch_source_t CompanionPttTimer = NULL;

static CGEventRef CompanionGestureTapCallback(CGEventTapProxy proxy, CGEventType type, CGEventRef event, void *context) {
    (void)proxy;
    (void)context;
    if (!CompanionGestureTapEnabled) return event;
    if (type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput) {
        if (CompanionGestureTap) CGEventTapEnable(CompanionGestureTap, true);
        return event;
    }
    if (CGEventGetIntegerValueField(event, kCGEventSourceUserData) == 0x4b4c4155) return event;
    int64_t keyCode = CGEventGetIntegerValueField(event, kCGKeyboardEventKeycode);
    CGEventFlags flags = CGEventGetFlags(event);
    BOOL altOnly = (flags & kCGEventFlagMaskAlternate) != 0
        && (flags & (kCGEventFlagMaskCommand | kCGEventFlagMaskControl | kCGEventFlagMaskShift)) == 0;
    if (type == kCGEventKeyDown && keyCode == 49 && altOnly) {
        BOOL isRepeat = CGEventGetIntegerValueField(event, kCGKeyboardEventAutorepeat) != 0;
        if (!isRepeat && !CompanionOptionSpaceDown) {
            CompanionOptionSpaceDown = YES;
            CompanionPttActive = NO;
            CompanionOptionSpaceDownAt = CFAbsoluteTimeGetCurrent();
            if (CompanionPttTimer) { dispatch_source_cancel(CompanionPttTimer); CompanionPttTimer = NULL; }
            dispatch_source_t timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
            dispatch_source_set_timer(timer, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(320 * NSEC_PER_MSEC)), DISPATCH_TIME_FOREVER, 20 * NSEC_PER_MSEC);
            dispatch_source_set_event_handler(timer, ^{
                if (CompanionOptionSpaceDown && !CompanionPttActive && CompanionGestureTapEnabled) {
                    CompanionPttActive = YES;
                    WriteFramedJson(@{@"event": @"companionGesture", @"gesture": @"ptt-start", @"atMs": @(NowMs())});
                }
            });
            CompanionPttTimer = timer;
            dispatch_resume(timer);
        }
    } else if (type == kCGEventKeyUp && keyCode == 49 && CompanionOptionSpaceDown) {
        CompanionOptionSpaceDown = NO;
        if (CompanionPttTimer) { dispatch_source_cancel(CompanionPttTimer); CompanionPttTimer = NULL; }
        double now = CFAbsoluteTimeGetCurrent();
        if (CompanionPttActive) {
            CompanionPttActive = NO;
            CompanionLastTapUpAt = 0.0;
            WriteFramedJson(@{@"event": @"companionGesture", @"gesture": @"ptt-end", @"atMs": @(NowMs())});
        } else if (now - CompanionOptionSpaceDownAt < 0.32) {
            if (CompanionLastTapUpAt > 0.0 && (now - CompanionLastTapUpAt) < 0.32) {
                CompanionLastTapUpAt = 0.0;
                WriteFramedJson(@{@"event": @"companionGesture", @"gesture": @"double-tap", @"atMs": @(NowMs())});
            } else {
                CompanionLastTapUpAt = now;
            }
        }
    }
    return event;
}

static NSDictionary *SetCompanionGestureTapRpc(NSDictionary *args) {
    BOOL enable = [args[@"enabled"] isKindOfClass:NSNumber.class] && [args[@"enabled"] boolValue];
    if (enable == CompanionGestureTapEnabled) {
        return @{@"enabled": (CompanionGestureTapEnabled ? @YES : @NO), @"tapActive": (CompanionGestureTap != NULL ? @YES : @NO)};
    }
    if (enable) {
        if (!CompanionGestureTap) {
            CGEventMask mask = CGEventMaskBit(kCGEventKeyDown) | CGEventMaskBit(kCGEventKeyUp);
            CFMachPortRef tap = CGEventTapCreate(kCGHIDEventTap, kCGHeadInsertEventTap, kCGEventTapOptionListenOnly, mask, CompanionGestureTapCallback, NULL);
            if (!tap) {
                return @{@"enabled": @NO, @"tapActive": @NO, @"reason": @"event_tap_unavailable"};
            }
            CFRunLoopSourceRef src = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0);
            CFRunLoopAddSource(CFRunLoopGetMain(), src, kCFRunLoopCommonModes);
            CGEventTapEnable(tap, true);
            CompanionGestureTap = tap;
            CompanionGestureSource = src;
        }
        CompanionGestureTapEnabled = YES;
    } else {
        CompanionGestureTapEnabled = NO;
        CompanionOptionSpaceDown = NO;
        CompanionPttActive = NO;
        if (CompanionPttTimer) { dispatch_source_cancel(CompanionPttTimer); CompanionPttTimer = NULL; }
        if (CompanionGestureTap) {
            CGEventTapEnable(CompanionGestureTap, false);
            if (CompanionGestureSource) {
                CFRunLoopRemoveSource(CFRunLoopGetMain(), CompanionGestureSource, kCFRunLoopCommonModes);
                CFRelease(CompanionGestureSource);
                CompanionGestureSource = NULL;
            }
            CFMachPortInvalidate(CompanionGestureTap);
            CFRelease(CompanionGestureTap);
            CompanionGestureTap = NULL;
        }
    }
    return @{@"enabled": (CompanionGestureTapEnabled ? @YES : @NO), @"tapActive": (CompanionGestureTap != NULL ? @YES : @NO)};
}

static io_connect_t SharedIoHidConn = IO_OBJECT_NULL;
static io_connect_t AcquireSharedIoHidConnect(void) {
    if (SharedIoHidConn != IO_OBJECT_NULL) return SharedIoHidConn;
    io_service_t service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching(kIOHIDSystemClass));
    if (service == IO_OBJECT_NULL) return IO_OBJECT_NULL;
    io_connect_t connect = IO_OBJECT_NULL;
    kern_return_t openKr = IOServiceOpen(service, mach_task_self(), kIOHIDParamConnectType, &connect);
    IOObjectRelease(service);
    if (openKr != KERN_SUCCESS || connect == IO_OBJECT_NULL) return IO_OBJECT_NULL;
    SharedIoHidConn = connect;
    return SharedIoHidConn;
}
static void ResetSharedIoHidConnect(void) {
    if (SharedIoHidConn != IO_OBJECT_NULL) {
        IOServiceClose(SharedIoHidConn);
        SharedIoHidConn = IO_OBJECT_NULL;
    }
}

static double QueryHidPointerAcceleration(void) {
    double accel = -1.0;
    io_connect_t connect = AcquireSharedIoHidConnect();
    if (connect != IO_OBJECT_NULL) {
        double value = 0.0;
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        if (IOHIDGetAccelerationWithKey(connect, CFSTR(kIOHIDMouseAccelerationType), &value) == KERN_SUCCESS) {
            accel = value;
        }
#pragma clang diagnostic pop
    }
    return accel;
}

static BOOL TryPostIoHidPointerEvent(CGEventType type, CGPoint point) {
    io_connect_t connect = AcquireSharedIoHidConnect();
    if (connect == IO_OBJECT_NULL) return NO;
    IOGPoint loc;
    loc.x = (SInt16)fmax(-32768.0, fmin(32767.0, round(point.x)));
    loc.y = (SInt16)fmax(-32768.0, fmin(32767.0, round(point.y)));
    NXEventData ev;
    memset(&ev, 0, sizeof(ev));
    UInt32 hidType = NX_MOUSEMOVED;
    if (type == kCGEventLeftMouseDown) { hidType = NX_LMOUSEDOWN; ev.mouse.click = 1; }
    else if (type == kCGEventLeftMouseUp) { hidType = NX_LMOUSEUP; ev.mouse.click = 1; }
    else if (type == kCGEventRightMouseDown) { hidType = NX_RMOUSEDOWN; ev.mouse.click = 1; }
    else if (type == kCGEventRightMouseUp) { hidType = NX_RMOUSEUP; ev.mouse.click = 1; }
    else if (type == kCGEventLeftMouseDragged) { hidType = NX_LMOUSEDRAGGED; }
    else if (type == kCGEventRightMouseDragged) { hidType = NX_RMOUSEDRAGGED; }
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    kern_return_t postKr = IOHIDPostEvent(connect, hidType, loc, &ev, kNXEventDataVersion, 0, kIOHIDSetCursorPosition);
#pragma clang diagnostic pop
    if (postKr != KERN_SUCCESS) {
        ResetSharedIoHidConnect();
        connect = AcquireSharedIoHidConnect();
        if (connect == IO_OBJECT_NULL) return NO;
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        postKr = IOHIDPostEvent(connect, hidType, loc, &ev, kNXEventDataVersion, 0, kIOHIDSetCursorPosition);
#pragma clang diagnostic pop
    }
    return postKr == KERN_SUCCESS;
}

static BOOL TryPostIoHidClick(CGPoint point, NSString *button, NSInteger clickCount) {
    KlausPointerPassthroughState ptState = KlausOverlayBeginPointerPassthrough(point.x, point.y);
    @try {
        CGEventType downType = [button isEqualToString:@"right"] ? kCGEventRightMouseDown : kCGEventLeftMouseDown;
        CGEventType upType = [button isEqualToString:@"right"] ? kCGEventRightMouseUp : kCGEventLeftMouseUp;
        if (!TryPostIoHidPointerEvent(kCGEventMouseMoved, point)) return NO;
        for (NSInteger c = 0; c < MAX(1, clickCount); c++) {
            if (!TryPostIoHidPointerEvent(downType, point)) return NO;
            HighResSleepSeconds(0.001);
            if (!TryPostIoHidPointerEvent(upType, point)) return NO;
            if (c + 1 < clickCount) HighResSleepSeconds(0.008);
        }
        return YES;
    } @finally {
        KlausOverlayEndPointerPassthrough(ptState);
    }
}

static BOOL TryPostIoHidScroll(CGPoint point, int32_t deltaY, int32_t deltaX) {
    io_connect_t connect = AcquireSharedIoHidConnect();
    if (connect == IO_OBJECT_NULL) return NO;
    KlausPointerPassthroughState ptState = KlausOverlayBeginPointerPassthrough(point.x, point.y);
    @try {
        IOGPoint loc;
        loc.x = (SInt16)fmax(-32768.0, fmin(32767.0, round(point.x)));
        loc.y = (SInt16)fmax(-32768.0, fmin(32767.0, round(point.y)));
        NXEventData ev;
        memset(&ev, 0, sizeof(ev));
        ev.scrollWheel.deltaAxis1 = deltaY;
        ev.scrollWheel.deltaAxis2 = deltaX;
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        kern_return_t postKr = IOHIDPostEvent(connect, NX_SCROLLWHEELMOVED, loc, &ev, kNXEventDataVersion, 0, kIOHIDSetCursorPosition);
#pragma clang diagnostic pop
        if (postKr != KERN_SUCCESS) {
            ResetSharedIoHidConnect();
        }
        return postKr == KERN_SUCCESS;
    } @finally {
        KlausOverlayEndPointerPassthrough(ptState);
    }
}

static BOOL TryPostIoHidDrag(CGPoint from, CGPoint to) {
    KlausPointerPassthroughState ptState = KlausOverlayBeginPointerPassthrough(from.x, from.y);
    @try {
        if (!TryPostIoHidPointerEvent(kCGEventMouseMoved, from)) return NO;
        if (!TryPostIoHidPointerEvent(kCGEventLeftMouseDown, from)) return NO;
        const int steps = 4;
        for (int i = 1; i <= steps; i++) {
            double t = (double)i / (double)steps;
            CGPoint p = CGPointMake(from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t);
            if (!TryPostIoHidPointerEvent(kCGEventLeftMouseDragged, p)) {
                (void)TryPostIoHidPointerEvent(kCGEventLeftMouseUp, p);
                return NO;
            }
            HighResSleepSeconds(0.003);
        }
        return TryPostIoHidPointerEvent(kCGEventLeftMouseUp, to);
    } @finally {
        KlausOverlayEndPointerPassthrough(ptState);
    }
}

// --- VideoToolbox hardware capability (cached once) + persistent real-time encoder + AVAssetWriter MP4 review recorder ---
static BOOL ProbeVideoToolboxHardware(void) {
    static BOOL cached = NO;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        VTCompressionSessionRef session = NULL;
        NSDictionary *spec = @{(__bridge NSString *)kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder: @YES};
        OSStatus status = VTCompressionSessionCreate(kCFAllocatorDefault, 640, 360, kCMVideoCodecType_H264,
            (__bridge CFDictionaryRef)spec, NULL, NULL, NULL, NULL, &session);
        if (session) {
            VTCompressionSessionInvalidate(session);
            CFRelease(session);
        }
        cached = (status == noErr);
    });
    return cached;
}

typedef struct {
    size_t encodedBytes;
    CMSampleBufferRef sampleBuffer;
    BOOL completed;
} PersistentVtFrameResult;

static void PersistentVtOutputCallback(
    void *outputCallbackRefCon,
    void *sourceFrameRefCon,
    OSStatus status,
    VTEncodeInfoFlags infoFlags,
    CMSampleBufferRef sampleBuffer
) {
    (void)outputCallbackRefCon;
    (void)infoFlags;
    PersistentVtFrameResult *res = (PersistentVtFrameResult *)sourceFrameRefCon;
    if (!res) return;
    if (status == noErr && sampleBuffer) {
        CMBlockBufferRef bb = CMSampleBufferGetDataBuffer(sampleBuffer);
        if (bb) res->encodedBytes = CMBlockBufferGetDataLength(bb);
        res->sampleBuffer = (CMSampleBufferRef)CFRetain(sampleBuffer);
    }
    res->completed = YES;
}

static VTCompressionSessionRef PersistentVtSession = NULL;
static CMFormatDescriptionRef PersistentVtFormatDesc = NULL;
static int32_t PersistentVtWidth = 0;
static int32_t PersistentVtHeight = 0;

static VTCompressionSessionRef EnsurePersistentVtSession(int32_t evenW, int32_t evenH, int32_t fps, BOOL *reusedOut) {
    if (reusedOut) *reusedOut = NO;
    if (evenW < 32 || evenH < 32) return NULL;
    if (PersistentVtSession && PersistentVtFormatDesc && PersistentVtWidth == evenW && PersistentVtHeight == evenH) {
        if (reusedOut) *reusedOut = YES;
        return PersistentVtSession;
    }
    if (PersistentVtSession) {
        VTCompressionSessionInvalidate(PersistentVtSession);
        CFRelease(PersistentVtSession);
        PersistentVtSession = NULL;
    }
    if (PersistentVtFormatDesc) {
        CFRelease(PersistentVtFormatDesc);
        PersistentVtFormatDesc = NULL;
    }
    NSDictionary *spec = @{(__bridge NSString *)kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder: @YES};
    OSStatus createStatus = VTCompressionSessionCreate(
        kCFAllocatorDefault, evenW, evenH, kCMVideoCodecType_H264,
        (__bridge CFDictionaryRef)spec, NULL, NULL, PersistentVtOutputCallback, NULL, &PersistentVtSession);
    if (createStatus != noErr || !PersistentVtSession) {
        PersistentVtSession = NULL;
        return NULL;
    }
    VTSessionSetProperty(PersistentVtSession, kVTCompressionPropertyKey_RealTime, kCFBooleanTrue);
    VTSessionSetProperty(PersistentVtSession, kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse);
    VTSessionSetProperty(PersistentVtSession, kVTCompressionPropertyKey_ProfileLevel, kVTProfileLevel_H264_Main_AutoLevel);
    int32_t maxKey = MAX(1, fps * 2);
    CFNumberRef keyRef = CFNumberCreate(kCFAllocatorDefault, kCFNumberSInt32Type, &maxKey);
    if (keyRef) {
        VTSessionSetProperty(PersistentVtSession, kVTCompressionPropertyKey_MaxKeyFrameInterval, keyRef);
        CFRelease(keyRef);
    }
    int32_t bitrate = MAX(600000, evenW * evenH * 2);
    CFNumberRef brRef = CFNumberCreate(kCFAllocatorDefault, kCFNumberSInt32Type, &bitrate);
    if (brRef) {
        VTSessionSetProperty(PersistentVtSession, kVTCompressionPropertyKey_AverageBitRate, brRef);
        CFRelease(brRef);
    }
    VTCompressionSessionPrepareToEncodeFrames(PersistentVtSession);
    // Warm up once to obtain the H.264 CMFormatDescription (SPS/PPS avcC) required by AVAssetWriter passthrough.
    CVPixelBufferRef warmPb = NULL;
    NSDictionary *pbAttrs = @{
        (__bridge NSString *)kCVPixelBufferCGImageCompatibilityKey: @YES,
        (__bridge NSString *)kCVPixelBufferCGBitmapContextCompatibilityKey: @YES,
    };
    if (CVPixelBufferCreate(kCFAllocatorDefault, (size_t)evenW, (size_t)evenH, kCVPixelFormatType_32BGRA, (__bridge CFDictionaryRef)pbAttrs, &warmPb) == kCVReturnSuccess && warmPb) {
        PersistentVtFrameResult warmRes = { 0, NULL, NO };
        NSDictionary *kfProps = @{(__bridge NSString *)kVTEncodeFrameOptionKey_ForceKeyFrame: @YES};
        OSStatus wSt = VTCompressionSessionEncodeFrame(
            PersistentVtSession, warmPb, CMTimeMake(0, MAX(1, fps)), CMTimeMake(1, MAX(1, fps)),
            (__bridge CFDictionaryRef)kfProps, &warmRes, NULL);
        if (wSt == noErr) VTCompressionSessionCompleteFrames(PersistentVtSession, CMTimeMake(0, MAX(1, fps)));
        if (warmRes.sampleBuffer) {
            CMFormatDescriptionRef desc = CMSampleBufferGetFormatDescription(warmRes.sampleBuffer);
            if (desc) PersistentVtFormatDesc = (CMFormatDescriptionRef)CFRetain(desc);
            CFRelease(warmRes.sampleBuffer);
        }
        CVPixelBufferRelease(warmPb);
    }
    if (!PersistentVtFormatDesc) {
        VTCompressionSessionInvalidate(PersistentVtSession);
        CFRelease(PersistentVtSession);
        PersistentVtSession = NULL;
        return NULL;
    }
    PersistentVtWidth = evenW;
    PersistentVtHeight = evenH;
    return PersistentVtSession;
}

static NSData *EncodeJpegFastImageIO(CGImageRef image, double quality) {
    if (!image) return nil;
    // >= 256 KiB capacity uses MALLOC_LARGE so temporary JPEG buffers munmap cleanly
    // instead of fragmenting MALLOC_SMALL pages across streaming frames.
    NSMutableData *data = [NSMutableData dataWithCapacity:262144];
    CGImageDestinationRef dest = CGImageDestinationCreateWithData((__bridge CFMutableDataRef)data, CFSTR("public.jpeg"), 1, NULL);
    if (!dest) return nil;
    NSDictionary *props = @{(__bridge NSString *)kCGImageDestinationLossyCompressionQuality: @(fmax(0.1, fmin(1.0, quality)))};
    CGImageDestinationAddImage(dest, image, (__bridge CFDictionaryRef)props);
    BOOL ok = CGImageDestinationFinalize(dest);
    CFRelease(dest);
    return ok && data.length > 0 ? data : nil;
}

@interface ReviewVideoRecorder : NSObject
@property(nonatomic) AVAssetWriter *writer;
@property(nonatomic) AVAssetWriterInput *videoInput;
@property(nonatomic) AVAssetWriterInput *audioInput;
@property(nonatomic) AVAssetWriterInputPixelBufferAdaptor *adaptor;
@property(nonatomic) NSString *outputPath;
@property(nonatomic) NSString *audioCodecName;
@property(nonatomic) NSInteger width;
@property(nonatomic) NSInteger height;
@property(nonatomic) NSInteger fps;
@property(nonatomic) int64_t frameCount;
@property(nonatomic) int64_t audioSampleCount;
@property(nonatomic) double audioSampleRate;
@property(nonatomic) int audioChannels;
@property(nonatomic) double startedAtMs;
@property(nonatomic) BOOL recording;
@property(nonatomic) BOOL hardwareAccelerated;
@property(nonatomic) BOOL usesPersistentVtPassthrough;
@property(nonatomic) BOOL vtSessionReused;
@property(nonatomic) uint64_t vtEncodedBytesTotal;
@property(nonatomic) double vtEncodeMsTotal;
@property(nonatomic) NSMutableData *mixSamples;
@property(nonatomic) int64_t uplinkCursorSamples;
@property(nonatomic) int64_t downlinkCursorSamples;
@end

@implementation ReviewVideoRecorder
- (BOOL)flushPcm16Mono48k:(const int16_t *)samples count:(NSUInteger)numFrames {
    if (!self.audioInput || !samples || numFrames == 0) return NO;
    int waitCycles = 0;
    while (!self.audioInput.isReadyForMoreMediaData && waitCycles < 30) {
        [NSThread sleepForTimeInterval:0.004];
        waitCycles++;
    }
    if (!self.audioInput.isReadyForMoreMediaData) return NO;

    AudioStreamBasicDescription asbd;
    memset(&asbd, 0, sizeof(asbd));
    asbd.mSampleRate = self.audioSampleRate;
    asbd.mFormatID = kAudioFormatLinearPCM;
    asbd.mFormatFlags = kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked;
    asbd.mFramesPerPacket = 1;
    asbd.mChannelsPerFrame = 1;
    asbd.mBitsPerChannel = 16;
    asbd.mBytesPerPacket = 2;
    asbd.mBytesPerFrame = 2;

    CMAudioFormatDescriptionRef fmt = NULL;
    if (CMAudioFormatDescriptionCreate(kCFAllocatorDefault, &asbd, 0, NULL, 0, NULL, NULL, &fmt) != noErr || !fmt) {
        return NO;
    }

    size_t copyLen = numFrames * sizeof(int16_t);
    void *copyBuf = malloc(copyLen);
    if (!copyBuf) { CFRelease(fmt); return NO; }
    memcpy(copyBuf, samples, copyLen);

    CMBlockBufferRef blockBuf = NULL;
    OSStatus status = CMBlockBufferCreateWithMemoryBlock(
        kCFAllocatorDefault, copyBuf, copyLen, kCFAllocatorMalloc, NULL, 0, copyLen, 0, &blockBuf);
    if (status != kCMBlockBufferNoErr || !blockBuf) {
        free(copyBuf);
        CFRelease(fmt);
        return NO;
    }

    CMTime pts = CMTimeMake(self.audioSampleCount, (int32_t)llround(self.audioSampleRate));
    CMSampleTimingInfo timing;
    timing.duration = CMTimeMake(1, (int32_t)llround(self.audioSampleRate));
    timing.presentationTimeStamp = pts;
    timing.decodeTimeStamp = kCMTimeInvalid;

    CMSampleBufferRef sampleBuf = NULL;
    status = CMSampleBufferCreateReady(
        kCFAllocatorDefault, blockBuf, fmt, (CMItemCount)numFrames, 1, &timing, 0, NULL, &sampleBuf);
    CFRelease(blockBuf);
    CFRelease(fmt);
    if (status != noErr || !sampleBuf) return NO;

    BOOL ok = [self.audioInput appendSampleBuffer:sampleBuf];
    CFRelease(sampleBuf);
    if (ok) self.audioSampleCount += (int64_t)numFrames;
    return ok;
}

- (BOOL)appendPcm16Bytes:(const void *)bytes byteLength:(NSUInteger)byteLength sampleRate:(double)sampleRate channels:(int)channels direction:(NSString *)direction {
    if (!self.recording || !self.audioInput || !bytes || byteLength < 2) return NO;
    double inRate = sampleRate >= 8000.0 ? sampleRate : self.audioSampleRate;
    int ch = channels >= 1 && channels <= 2 ? channels : 1;
    NSUInteger bytesPerFrame = (NSUInteger)(2 * ch);
    NSUInteger inFrames = byteLength / bytesPerFrame;
    if (inFrames == 0) return NO;

    const int16_t *inPcm = (const int16_t *)bytes;
    double targetRate = self.audioSampleRate > 0 ? self.audioSampleRate : 48000.0;
    NSUInteger outFrames = (NSUInteger)llround((double)inFrames * (targetRate / inRate));
    if (outFrames == 0) return NO;

    // Anchor each direction (uplink vs downlink) independently to wall-clock elapsed time so
    // full-duplex speech mixes cleanly at matching timestamps instead of concatenating serially.
    int64_t wallSample = (int64_t)llround(fmax(0.0, NowMs() - self.startedAtMs) * (targetRate / 1000.0));
    BOOL isDownlink = [direction isEqualToString:@"downlink"];
    int64_t cursor = isDownlink ? self.downlinkCursorSamples : self.uplinkCursorSamples;
    int64_t startOffset = cursor;
    if (startOffset == 0 && wallSample > 0 && wallSample <= (int64_t)(targetRate * 60.0)) {
        startOffset = wallSample;
    } else if (wallSample > startOffset + (int64_t)(targetRate * 0.25)) {
        startOffset = wallSample;
    }
    int64_t endOffset = startOffset + (int64_t)outFrames;
    int64_t maxMixSamples = (int64_t)(targetRate * 600.0); // 10 min safety cap
    if (endOffset > maxMixSamples) endOffset = maxMixSamples;
    if (endOffset <= startOffset) return NO;

    if (!self.mixSamples) self.mixSamples = [NSMutableData data];
    NSUInteger requiredBytes = (NSUInteger)endOffset * sizeof(int32_t);
    if (self.mixSamples.length < requiredBytes) {
        [self.mixSamples setLength:requiredBytes];
    }
    int32_t *mix = (int32_t *)self.mixSamples.mutableBytes;
    double step = inFrames > 1 ? ((double)(inFrames - 1) / (double)MAX((NSUInteger)1, outFrames - 1)) : 0.0;
    NSUInteger writeCount = (NSUInteger)(endOffset - startOffset);
    for (NSUInteger i = 0; i < writeCount; i++) {
        double srcPos = (double)i * step;
        NSUInteger idx0 = (NSUInteger)floor(srcPos);
        NSUInteger idx1 = idx0 + 1 < inFrames ? idx0 + 1 : idx0;
        double frac = srcPos - (double)idx0;
        double s0 = ch == 2
            ? (((double)inPcm[idx0 * 2] + (double)inPcm[idx0 * 2 + 1]) * 0.5)
            : (double)inPcm[idx0];
        double s1 = ch == 2
            ? (((double)inPcm[idx1 * 2] + (double)inPcm[idx1 * 2 + 1]) * 0.5)
            : (double)inPcm[idx1];
        int32_t sample = (int32_t)llround(s0 + (s1 - s0) * frac);
        mix[(NSUInteger)startOffset + i] += sample;
    }
    if (isDownlink) self.downlinkCursorSamples = endOffset;
    else self.uplinkCursorSamples = endOffset;
    return YES;
}

- (NSDictionary *)startAtPath:(NSString *)path width:(NSInteger)w height:(NSInteger)h fps:(NSInteger)fps {
    if (self.recording) [self stop];
    NSInteger evenW = (w < 64 ? 64 : (w > 1920 ? 1920 : w)) & ~1;
    NSInteger evenH = (h < 64 ? 64 : (h > 1080 ? 1080 : h)) & ~1;
    NSInteger clampedFps = fps < 1 ? 1 : (fps > 30 ? 30 : fps);
    NSURL *url = [NSURL fileURLWithPath:path];
    [NSFileManager.defaultManager removeItemAtURL:url error:nil];
    NSError *err = nil;
    AVAssetWriter *writer = [AVAssetWriter assetWriterWithURL:url fileType:AVFileTypeMPEG4 error:&err];
    if (!writer || err) Fail([NSString stringWithFormat:@"Review MP4 writer init failed: %@", err.localizedDescription ?: @"unknown"]);
    BOOL vtReused = NO;
    VTCompressionSessionRef vtSession = EnsurePersistentVtSession((int32_t)evenW, (int32_t)evenH, (int32_t)clampedFps, &vtReused);
    AVAssetWriterInput *input = nil;
    AVAssetWriterInputPixelBufferAdaptor *adaptor = nil;
    BOOL usesVtPassthrough = NO;
    if (vtSession && PersistentVtFormatDesc) {
        // Real production VideoToolbox H.264 passthrough: compressed CMSampleBuffer frames from the
        // persistent VTCompressionSession are written directly into the MP4 track with zero discarded bytes.
        input = [AVAssetWriterInput assetWriterInputWithMediaType:AVMediaTypeVideo outputSettings:nil sourceFormatHint:PersistentVtFormatDesc];
        input.expectsMediaDataInRealTime = YES;
        usesVtPassthrough = YES;
    } else {
        NSDictionary *videoSettings = @{
            AVVideoCodecKey: AVVideoCodecTypeH264,
            AVVideoWidthKey: @(evenW),
            AVVideoHeightKey: @(evenH),
            AVVideoCompressionPropertiesKey: @{
                AVVideoAverageBitRateKey: @(evenW * evenH * 2),
                AVVideoProfileLevelKey: AVVideoProfileLevelH264MainAutoLevel,
                AVVideoMaxKeyFrameIntervalKey: @(clampedFps * 2),
            },
        };
        input = [AVAssetWriterInput assetWriterInputWithMediaType:AVMediaTypeVideo outputSettings:videoSettings];
        input.expectsMediaDataInRealTime = YES;
        NSDictionary *pbAttrs = @{
            (__bridge NSString *)kCVPixelBufferPixelFormatTypeKey: @(kCVPixelFormatType_32BGRA),
            (__bridge NSString *)kCVPixelBufferWidthKey: @(evenW),
            (__bridge NSString *)kCVPixelBufferHeightKey: @(evenH),
        };
        adaptor = [AVAssetWriterInputPixelBufferAdaptor assetWriterInputPixelBufferAdaptorWithAssetWriterInput:input sourcePixelBufferAttributes:pbAttrs];
    }
    if (![writer canAddInput:input]) Fail(@"Review MP4 writer rejected H.264 video input");
    [writer addInput:input];

    // Attach real audio track: prefer Opus in MP4 if supported by AVAssetWriter, fallback to AAC-LC 48kHz.
    AVAssetWriterInput *audioInput = nil;
    NSString *audioCodecName = @"none";
    double audioRate = 48000.0;
    int audioChannels = 1;
    NSArray<NSDictionary *> *audioCandidates = @[
        @{
            @"name": @"opus",
            @"settings": @{
                AVFormatIDKey: @(kAudioFormatOpus),
                AVSampleRateKey: @(audioRate),
                AVNumberOfChannelsKey: @(audioChannels),
                AVEncoderBitRateKey: @(48000),
            },
        },
        @{
            @"name": @"aac",
            @"settings": @{
                AVFormatIDKey: @(kAudioFormatMPEG4AAC),
                AVSampleRateKey: @(audioRate),
                AVNumberOfChannelsKey: @(audioChannels),
                AVEncoderBitRateKey: @(64000),
            },
        },
    ];
    for (NSDictionary *cand in audioCandidates) {
        @try {
            NSDictionary *audioSettings = cand[@"settings"];
            if ([writer canApplyOutputSettings:audioSettings forMediaType:AVMediaTypeAudio]) {
                AVAssetWriterInput *candidateInput = [AVAssetWriterInput assetWriterInputWithMediaType:AVMediaTypeAudio outputSettings:audioSettings];
                candidateInput.expectsMediaDataInRealTime = YES;
                if ([writer canAddInput:candidateInput]) {
                    [writer addInput:candidateInput];
                    audioInput = candidateInput;
                    audioCodecName = cand[@"name"];
                    break;
                }
            }
        } @catch (NSException *ignored) {
            (void)ignored;
        }
    }

    if (![writer startWriting]) Fail([NSString stringWithFormat:@"Review MP4 writer failed to start: %@", writer.error.localizedDescription ?: @"unknown"]);
    [writer startSessionAtSourceTime:kCMTimeZero];
    self.writer = writer;
    self.videoInput = input;
    self.audioInput = audioInput;
    self.adaptor = adaptor;
    self.outputPath = path;
    self.audioCodecName = audioCodecName;
    self.width = evenW;
    self.height = evenH;
    self.fps = clampedFps;
    self.frameCount = 0;
    self.audioSampleCount = 0;
    self.audioSampleRate = audioRate;
    self.audioChannels = audioChannels;
    self.startedAtMs = NowMs();
    self.hardwareAccelerated = ProbeVideoToolboxHardware();
    self.usesPersistentVtPassthrough = usesVtPassthrough;
    self.vtSessionReused = vtReused;
    self.vtEncodedBytesTotal = 0;
    self.vtEncodeMsTotal = 0.0;
    self.mixSamples = [NSMutableData data];
    self.uplinkCursorSamples = 0;
    self.downlinkCursorSamples = 0;
    self.recording = YES;
    return @{
        @"recording": @YES,
        @"path": path,
        @"width": @(evenW),
        @"height": @(evenH),
        @"fps": @(clampedFps),
        @"codec": @"h264",
        @"videoEncoder": usesVtPassthrough ? @"persistent_videotoolbox_h264" : @"avassetwriter_h264",
        @"vtSessionReused": vtReused ? @YES : @NO,
        @"audioCodec": audioCodecName,
        @"audioSampleRate": @(audioRate),
        @"hardwareAccelerated": self.hardwareAccelerated ? @YES : @NO,
    };
}
- (BOOL)appendCGImage:(CGImageRef)image {
    if (!self.recording || !image || !self.videoInput.isReadyForMoreMediaData) return NO;
    CVPixelBufferRef pb = NULL;
    CVPixelBufferPoolRef pool = self.adaptor ? self.adaptor.pixelBufferPool : NULL;
    if (pool) {
        CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &pb);
    } else {
        NSDictionary *attrs = @{(__bridge NSString *)kCVPixelBufferCGImageCompatibilityKey: @YES, (__bridge NSString *)kCVPixelBufferCGBitmapContextCompatibilityKey: @YES};
        CVPixelBufferCreate(kCFAllocatorDefault, (size_t)self.width, (size_t)self.height, kCVPixelFormatType_32BGRA, (__bridge CFDictionaryRef)attrs, &pb);
    }
    if (!pb) return NO;
    CVPixelBufferLockBaseAddress(pb, 0);
    CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
    CGContextRef ctx = CGBitmapContextCreate(CVPixelBufferGetBaseAddress(pb), (size_t)self.width, (size_t)self.height, 8, CVPixelBufferGetBytesPerRow(pb), cs,
        kCGImageAlphaPremultipliedFirst | kCGBitmapByteOrder32Little);
    CGColorSpaceRelease(cs);
    if (ctx) {
        CGContextSetInterpolationQuality(ctx, kCGInterpolationMedium);
        CGContextDrawImage(ctx, CGRectMake(0, 0, (CGFloat)self.width, (CGFloat)self.height), image);
        CGContextRelease(ctx);
    }
    CVPixelBufferUnlockBaseAddress(pb, 0);
    CMTime pts = CMTimeMake(self.frameCount, (int32_t)self.fps);
    CMTime dur = CMTimeMake(1, (int32_t)self.fps);
    BOOL ok = NO;
    if (self.usesPersistentVtPassthrough && PersistentVtSession) {
        double t0 = NowMs();
        PersistentVtFrameResult res = { 0, NULL, NO };
        NSDictionary *frameProps = (self.frameCount == 0 || (self.frameCount % MAX(1, self.fps * 2) == 0))
            ? @{(__bridge NSString *)kVTEncodeFrameOptionKey_ForceKeyFrame: @YES}
            : nil;
        OSStatus encStatus = VTCompressionSessionEncodeFrame(
            PersistentVtSession, pb, pts, dur, (__bridge CFDictionaryRef)frameProps, &res, NULL);
        if (encStatus == noErr) {
            VTCompressionSessionCompleteFrames(PersistentVtSession, pts);
        }
        double elapsed = fmax(0.0, NowMs() - t0);
        if (encStatus == noErr && res.completed && res.sampleBuffer) {
            ok = [self.videoInput appendSampleBuffer:res.sampleBuffer];
            if (ok) {
                self.vtEncodedBytesTotal += res.encodedBytes;
                self.vtEncodeMsTotal += elapsed;
            }
        }
        if (res.sampleBuffer) CFRelease(res.sampleBuffer);
    } else if (self.adaptor) {
        ok = [self.adaptor appendPixelBuffer:pb withPresentationTime:pts];
    }
    CVPixelBufferRelease(pb);
    if (ok) self.frameCount += 1;
    return ok;
}
- (NSDictionary *)stop {
    if (!self.recording) return @{@"recording": @NO, @"frameCount": @0};
    // Flush the unified 48kHz mixed uplink+downlink timeline aligned strictly to exact video duration.
    if (self.audioInput && self.frameCount > 0) {
        double videoSec = (double)self.frameCount / (double)MAX(1, self.fps);
        int64_t targetSamples = (int64_t)llround(videoSec * self.audioSampleRate);
        if (targetSamples > 0) {
            NSUInteger mixAvailable = self.mixSamples.length / sizeof(int32_t);
            const int32_t *mixPtr = mixAvailable > 0 ? (const int32_t *)self.mixSamples.bytes : NULL;
            NSUInteger chunkSamples = (NSUInteger)llround(self.audioSampleRate / 10.0); // 100ms chunks
            int16_t *chunkBuf = (int16_t *)malloc(chunkSamples * sizeof(int16_t));
            if (chunkBuf) {
                int64_t cursor = 0;
                while (cursor < targetSamples) {
                    NSUInteger count = (NSUInteger)((targetSamples - cursor) < (int64_t)chunkSamples
                        ? (targetSamples - cursor)
                        : (int64_t)chunkSamples);
                    for (NSUInteger i = 0; i < count; i++) {
                        NSUInteger idx = (NSUInteger)(cursor + (int64_t)i);
                        int32_t mixed = (mixPtr && idx < mixAvailable) ? mixPtr[idx] : 0;
                        if (mixed > 32767) mixed = 32767;
                        else if (mixed < -32768) mixed = -32768;
                        chunkBuf[i] = (int16_t)mixed;
                    }
                    if (![self flushPcm16Mono48k:chunkBuf count:count]) break;
                    cursor += (int64_t)count;
                }
                free(chunkBuf);
            }
        }
    }
    self.mixSamples = nil;
    self.recording = NO;
    [self.videoInput markAsFinished];
    if (self.audioInput) [self.audioInput markAsFinished];
    __block BOOL finished = NO;
    [self.writer finishWritingWithCompletionHandler:^{ finished = YES; }];
    double limit = CFAbsoluteTimeGetCurrent() + 5.0;
    while (!finished && CFAbsoluteTimeGetCurrent() < limit) {
        [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
    }
    NSString *path = self.outputPath ?: @"";
    NSDictionary *attrs = [NSFileManager.defaultManager attributesOfItemAtPath:path error:nil];
    unsigned long long sizeBytes = [attrs fileSize];
    int64_t frames = self.frameCount;
    int64_t audioSamples = self.audioSampleCount;
    NSString *audioCodec = self.audioCodecName ?: @"none";
    double durationMs = fmax(0.0, NowMs() - self.startedAtMs);
    BOOL hw = self.hardwareAccelerated;
    BOOL vtPassthrough = self.usesPersistentVtPassthrough;
    BOOL vtReused = self.vtSessionReused;
    uint64_t vtBytes = self.vtEncodedBytesTotal;
    double vtAvgMs = frames > 0 ? round((self.vtEncodeMsTotal / (double)frames) * 100.0) / 100.0 : 0.0;
    AVAssetWriterStatus status = self.writer.status;
    self.writer = nil; self.videoInput = nil; self.audioInput = nil; self.adaptor = nil;
    return @{
        @"recording": @NO,
        @"path": path,
        @"frameCount": @(frames),
        @"audioSampleCount": @(audioSamples),
        @"sizeBytes": @(sizeBytes),
        @"durationMs": @(llround(durationMs)),
        @"codec": @"h264",
        @"videoEncoder": vtPassthrough ? @"persistent_videotoolbox_h264" : @"avassetwriter_h264",
        @"vtSessionReused": vtReused ? @YES : @NO,
        @"vtEncodedBytesTotal": @(vtBytes),
        @"vtAvgEncodeMs": @(vtAvgMs),
        @"audioCodec": audioCodec,
        @"hardwareAccelerated": @(hw),
        @"completed": (status == AVAssetWriterStatusCompleted) ? @YES : @NO,
    };
}
@end

static ReviewVideoRecorder *ActiveReviewRecorder = nil;

@interface Screenshot : NSObject <SCStreamOutput, SCStreamDelegate>
@property(nonatomic) SCStream *stream;
@property(nonatomic) NSData *image;
@property(nonatomic) NSData *lumaGrid;
@property(nonatomic) BOOL jpeg;
@property(nonatomic) double jpegQuality;
@property(nonatomic) double maxDimension;
@property(nonatomic) BOOL hasCrop;
@property(nonatomic) CGRect cropFraction;
@property(nonatomic) CGRect appliedCropFraction;
@property(nonatomic) NSError *error;
@property(nonatomic) BOOL done;
@property(nonatomic) BOOL stopped;
@property(nonatomic) NSUInteger width;
@property(nonatomic) NSUInteger height;
@end
@implementation Screenshot
- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error { (void)stream; self.error = error; self.done = YES; }
- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)buffer ofType:(SCStreamOutputType)type {
    (void)stream; if (type != SCStreamOutputTypeScreen || self.done || !CMSampleBufferIsValid(buffer)) return;
    CVPixelBufferRef pixels = CMSampleBufferGetImageBuffer(buffer); if (!pixels) return;
    NSArray *attachments = (__bridge NSArray *)CMSampleBufferGetSampleAttachmentsArray(buffer, false);
    if (attachments.count && [attachments[0][SCStreamFrameInfoStatus] integerValue] != SCFrameStatusComplete) return;
    self.lumaGrid = ComputeLumaGrid(pixels);
    CIImage *image = [CIImage imageWithCVPixelBuffer:pixels]; CGImageRef cg = [[CIContext contextWithOptions:nil] createCGImage:image fromRect:image.extent];
    if (!cg) return;
    CGImageRef finalCg = NULL;
    if (self.hasCrop) {
        size_t fullW = CGImageGetWidth(cg);
        size_t fullH = CGImageGetHeight(cg);
        size_t cx = (size_t)fmin((double)(fullW > 0 ? fullW - 1 : 0), floor(self.cropFraction.origin.x * (double)fullW));
        size_t cy = (size_t)fmin((double)(fullH > 0 ? fullH - 1 : 0), floor(self.cropFraction.origin.y * (double)fullH));
        size_t cw = (size_t)fmax(1.0, round(self.cropFraction.size.width * (double)fullW));
        size_t ch = (size_t)fmax(1.0, round(self.cropFraction.size.height * (double)fullH));
        if (cx + cw > fullW) cw = fullW - cx;
        if (cy + ch > fullH) ch = fullH - cy;
        self.appliedCropFraction = CGRectMake(
            (double)cx / (double)fullW,
            (double)cy / (double)fullH,
            (double)cw / (double)fullW,
            (double)ch / (double)fullH
        );
        CGImageRef cropped = CGImageCreateWithImageInRect(cg, CGRectMake((CGFloat)cx, (CGFloat)cy, (CGFloat)cw, (CGFloat)ch));
        CGImageRelease(cg);
        if (!cropped) return;
        finalCg = ScaleCGImageToMaxDimension(cropped, self.maxDimension);
        CGImageRelease(cropped);
    } else {
        finalCg = cg;
    }
    if (!finalCg) return;
    self.width = CGImageGetWidth(finalCg);
    self.height = CGImageGetHeight(finalCg);
    NSBitmapImageRep *bitmap = [[NSBitmapImageRep alloc] initWithCGImage:finalCg]; CGImageRelease(finalCg);
    double quality = self.jpegQuality > 0 ? self.jpegQuality : ObservationJpegQuality;
    self.image = self.jpeg
        ? [bitmap representationUsingType:NSBitmapImageFileTypeJPEG properties:@{NSImageCompressionFactor: @(quality)}]
        : [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
    self.done = YES;
}
@end
static NSDictionary *EncodeResidentFrame(CVPixelBufferRef pixels, NSData *lumaGrid, CGRect scFrame, CGRect bounds, double jpegQuality) {
    CIImage *image = [CIImage imageWithCVPixelBuffer:pixels];
    CGImageRef cg = [SharedCIContext() createCGImage:image fromRect:image.extent];
    if (!cg) Fail(@"Approved window capture failed");
    NSUInteger width = CGImageGetWidth(cg);
    NSUInteger height = CGImageGetHeight(cg);
    NSBitmapImageRep *bitmap = [[NSBitmapImageRep alloc] initWithCGImage:cg];
    CGImageRelease(cg);
    double quality = jpegQuality > 0 ? jpegQuality : ObservationJpegQuality;
    NSData *encoded = [bitmap representationUsingType:NSBitmapImageFileTypeJPEG properties:@{NSImageCompressionFactor: @(quality)}];
    if (!encoded.length || encoded.length > 15 * 1024 * 1024) Fail(@"Approved window capture failed");
    NSMutableDictionary *result = [@{
        @"data": [encoded base64EncodedStringWithOptions:0],
        @"mimeType": @"image/jpeg",
        @"width": @(width),
        @"height": @(height),
    } mutableCopy];
    if (lumaGrid.length == 32 * 18) {
        result[@"lumaGrid"] = [lumaGrid base64EncodedStringWithOptions:0];
    }
    if (!CGRectEqualToRect(scFrame, bounds) && CGRectContainsRect(CGRectInset(bounds, -0.5, -0.5), scFrame)) {
        CGRect crop = CGRectIntersection(bounds, scFrame);
        if (!CGRectIsEmpty(crop)) result[@"bounds"] = Rectangle(crop);
    }
    return result;
}

static NSDictionary *Capture(pid_t pid, CGWindowID windowId, CGRect bounds, BOOL jpeg, CaptureOptions options) {
    Permissions(YES);
    if (ResidentPool && jpeg && !options.hasCrop) {
        if ([ResidentPool ensureStreamForPid:pid windowId:windowId bounds:bounds maxDimension:options.maxDimension]) {
            NSData *luma = nil;
            double ts = 0;
            CVPixelBufferRef pixels = [ResidentPool copyLatestFrameWithLuma:&luma timestampMs:&ts];
            if (pixels) {
                @try {
                    return EncodeResidentFrame(pixels, luma, ResidentPool.scFrame, bounds, options.jpegQuality);
                } @finally {
                    CVPixelBufferRelease(pixels);
                }
            }
        }
        [ResidentPool stopSynchronously];
    }
    __block BOOL found = NO; __block SCShareableContent *content = nil; __block NSError *failure = nil;
    [SCShareableContent getShareableContentExcludingDesktopWindows:YES onScreenWindowsOnly:YES completionHandler:^(SCShareableContent *value, NSError *error) {
        dispatch_async(dispatch_get_main_queue(), ^{ content = value; failure = error; found = YES; });
    }];
    WaitUntil(^BOOL { return found; }, 4); if (failure || !content) Fail(@"ScreenCaptureKit could not enumerate the approved window");
    SCWindow *target = nil; for (SCWindow *window in content.windows) if (window.windowID == windowId && window.owningApplication.processID == pid) target = window;
    CGRect frame = target ? target.frame : CGRectZero;
    if (!target || CGRectIsEmpty(frame) || !WithinFrameTolerance(frame, bounds, 8, 8, 16, 16)) Fail(@"Approved capture window changed");
    SCContentFilter *filter = [[SCContentFilter alloc] initWithDesktopIndependentWindow:target];
    // Cap cropped observations at <= 1280 px (`DefaultObservationMaxDimension`)
    // while capturing just enough native source resolution for small regions;
    // full-frame `imageDetail: "original"` keeps the 2560 px escape hatch.
    double outputLimit = options.hasCrop
        ? fmin(options.maxDimension, DefaultObservationMaxDimension)
        : options.maxDimension;
    double captureLimit = options.hasCrop
        ? fmin(OriginalObservationMaxDimension, outputLimit / fmax(0.001, fmax(options.cropFraction.size.width, options.cropFraction.size.height)))
        : outputLimit;
    double scale = fmin(2, captureLimit / fmax(frame.size.width, frame.size.height));
    SCStreamConfiguration *configuration = [SCStreamConfiguration new];
    configuration.width = (NSUInteger)fmax(1, floor(frame.size.width * scale)); configuration.height = (NSUInteger)fmax(1, floor(frame.size.height * scale));
    configuration.pixelFormat = kCVPixelFormatType_32BGRA; configuration.showsCursor = NO; configuration.queueDepth = 3;
    configuration.minimumFrameInterval = CMTimeMake(1, 30); configuration.capturesAudio = NO;
    if (@available(macOS 14.0, *)) { configuration.ignoreShadowsSingleWindow = YES; configuration.shouldBeOpaque = YES; }
    if (@available(macOS 14.2, *)) configuration.includeChildWindows = NO;
    Screenshot *capture = [Screenshot new];
    capture.jpeg = jpeg;
    capture.jpegQuality = options.jpegQuality;
    capture.maxDimension = outputLimit;
    capture.hasCrop = options.hasCrop;
    capture.cropFraction = options.cropFraction;
    capture.width = configuration.width;
    capture.height = configuration.height;
    capture.stream = [[SCStream alloc] initWithFilter:filter configuration:configuration delegate:capture];
    NSError *outputError = nil;
    if (![capture.stream addStreamOutput:capture type:SCStreamOutputTypeScreen sampleHandlerQueue:dispatch_get_main_queue() error:&outputError]) Fail(@"ScreenCaptureKit output could not be attached");
    [capture.stream startCaptureWithCompletionHandler:^(NSError *error) {
        if (error) dispatch_async(dispatch_get_main_queue(), ^{ capture.error = error; capture.done = YES; });
    }];
    @try { WaitUntil(^BOOL { return capture.done; }, 5); }
    @finally {
        [capture.stream stopCaptureWithCompletionHandler:^(NSError *error) { (void)error; dispatch_async(dispatch_get_main_queue(), ^{ capture.stopped = YES; }); }];
        // Cancellation still drains the entered stream before process exit.
        double limit = CFAbsoluteTimeGetCurrent() + 0.35;
        while (!capture.stopped && CFAbsoluteTimeGetCurrent() < limit) [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
    }
    if (capture.error || !capture.image.length || capture.image.length > 15 * 1024 * 1024) Fail(@"Approved window capture failed");
    NSMutableDictionary *result = [@{@"data": [capture.image base64EncodedStringWithOptions:0], @"mimeType": jpeg ? @"image/jpeg" : @"image/png", @"width": @(capture.width), @"height": @(capture.height)} mutableCopy];
    if (capture.lumaGrid.length == 32 * 18) {
        result[@"lumaGrid"] = [capture.lumaGrid base64EncodedStringWithOptions:0];
    }
    if (options.hasCrop) {
        CGRect f = capture.appliedCropFraction;
        CGRect cropInScreen = CGRectMake(
            frame.origin.x + f.origin.x * frame.size.width,
            frame.origin.y + f.origin.y * frame.size.height,
            f.size.width * frame.size.width,
            f.size.height * frame.size.height
        );
        CGRect clamped = CGRectIntersection(bounds, cropInScreen);
        if (!CGRectIsEmpty(clamped)) result[@"bounds"] = Rectangle(clamped);
    } else if (!CGRectEqualToRect(frame, bounds) && CGRectContainsRect(CGRectInset(bounds, -0.5, -0.5), frame)) {
        CGRect crop = CGRectIntersection(bounds, frame);
        if (!CGRectIsEmpty(crop)) result[@"bounds"] = Rectangle(crop);
    }
    return result;
}
static NSDictionary *State(NSDictionary *args) {
    Permissions(YES);
    NSDictionary *secureBefore = SecureInputStatusEx(YES);
    if ([secureBefore[@"active"] boolValue]) {
        Fail(@"Computer Use is blocked from observing window state while macOS Secure Input is active.");
    }
    NSRunningApplication *running = VerifiedApplication(Dict(args[@"app"]));
    AXUIElementRef app = AXUIElementCreateApplication(running.processIdentifier);
    @try {
        // Web renderers expose their document only after accessibility is enabled.
        // Unsupported attributes are harmless on native applications. Cache attempted
        // pids during a persistent session so non-acknowledging renderers do not
        // re-spin on every observation.
        AcquireAxEnablementAssertion(running.processIdentifier, app);
        double own = fmax(PostedAt, [args[@"lastOwnInputAt"] doubleValue]);
        if (own > 0) {
            double elapsedSec = (NowMs() - own) / 1000.0;
            BOOL fastMode = !args[@"imageDetail"] || [args[@"imageDetail"] isEqualToString:@"fast"] || [args[@"pointerSpeed"] isEqualToString:@"fast"];
            double minSettleSec = 0.03;
            double maxSettleSec = fastMode ? 0.12 : 0.25;
            if (elapsedSec < minSettleSec) Pause(minSettleSec - elapsedSec);
            if (ResidentPool && ResidentPool.active && LastPreActionLumaGrid.length == 32 * 18) {
                double capAt = CFAbsoluteTimeGetCurrent() + fmax(0.0, maxSettleSec - ((NowMs() - own) / 1000.0));
                while (CFAbsoluteTimeGetCurrent() < capAt) {
                    double frameTs = 0;
                    NSData *nowLuma = [ResidentPool currentLumaGridWithTimestamp:&frameTs];
                    if (frameTs > own && LumaGridDiffRatio(LastPreActionLumaGrid, nowLuma) >= 0.01) break;
                    Pause(0.015);
                }
            } else {
                double remaining = maxSettleSec - ((NowMs() - own) / 1000.0);
                if (remaining > 0) Pause(fmin(maxSettleSec, remaining));
            }
            LastPreActionLumaGrid = nil;
        }
        // Read the focused branch before enumerating the full window tree.
        id initialFocus = CopyAttribute(app, kAXFocusedUIElementAttribute);
        if ([NSProcessInfo.processInfo.environment[@"KLAUS_COMPUTER_USE_DIAGNOSTICS"] isEqualToString:@"1"] && IsElement(initialFocus)) fprintf(stderr, "accessibility focused role: %s\n", Attribute((__bridge AXUIElementRef)initialFocus, kAXRoleAttribute).UTF8String);
        double retryUntil = CFAbsoluteTimeGetCurrent() + 5;
        for (;;) {
            Check(); VerifiedApplication(Dict(args[@"app"]));
            @try {
                id root; NSDictionary *window = Window(app, running.processIdentifier, &root, YES);
                NSMutableArray *nodes = [NSMutableArray array]; NSUInteger budget = 0; BOOL truncated = NO;
                Walk((__bridge AXUIElementRef)root, window[@"path"], 0, nodes, &budget, &truncated);
                id menubar = CopyAttribute(app, kAXMenuBarAttribute);
                if (IsElement(menubar)) Walk((__bridge AXUIElementRef)menubar, @"menubar", 0, nodes, &budget, &truncated);
                BOOL busy = NO; for (NSDictionary *node in nodes) if ([node[@"busy"] boolValue]) { busy = YES; break; }
                if (busy && CFAbsoluteTimeGetCurrent() < retryUntil) { Pause(0.1); continue; }
                NSDictionary *image = Capture(running.processIdentifier, [window[@"windowId"] unsignedIntValue], ReadRectangle(window[@"bounds"]), YES, CaptureOptionsFromArgs(args, YES));
                VerifiedApplication(Dict(args[@"app"])); id after; NSDictionary *fresh = Window(app, running.processIdentifier, &after, NO);
                if (![fresh[@"windowId"] isEqual:window[@"windowId"]] || !SameRectangle(ReadRectangle(fresh[@"bounds"]), ReadRectangle(window[@"bounds"]))) Fail(@"Approved window moved during capture; request fresh state");
                NSMutableArray *confirmed = [NSMutableArray array]; NSUInteger confirmedBudget = 0; BOOL confirmedTruncated = NO;
                Walk((__bridge AXUIElementRef)after, fresh[@"path"], 0, confirmed, &confirmedBudget, &confirmedTruncated);
                id confirmedMenu = CopyAttribute(app, kAXMenuBarAttribute);
                if (IsElement(confirmedMenu)) Walk((__bridge AXUIElementRef)confirmedMenu, @"menubar", 0, confirmed, &confirmedBudget, &confirmedTruncated);
                BOOL changed = ![nodes isEqualToArray:confirmed] || truncated != confirmedTruncated;
                if (changed && CFAbsoluteTimeGetCurrent() < retryUntil) { Pause(0.1); continue; }
                NSString *windowTitle = Attribute((__bridge AXUIElementRef)after, kAXTitleAttribute);
                if (!windowTitle.length) {
                    NSArray *infos = (__bridge_transfer NSArray *)CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID);
                    NSDictionary *winInfo = WindowInfoById(infos, [window[@"windowId"] unsignedIntValue]);
                    windowTitle = Clean(winInfo[(id)kCGWindowName]);
                }
                if (IsPrivacyProtectedBundleId(running.bundleIdentifier) || IsPrivateBrowsingTitleForBundle(windowTitle, running.bundleIdentifier)) {
                    Fail([NSString stringWithFormat:@"Computer Use is blocked from observing protected window in '%@' for privacy reasons.", running.localizedName ?: Text(args[@"app"][@"input"])]);
                }
                NSDictionary *secure = SecureInputStatus();
                NSMutableDictionary *appDict = [Identity(running, Text(args[@"app"][@"input"])) mutableCopy];
                if (windowTitle.length) appDict[@"windowTitle"] = windowTitle;
                NSDictionary *axStats = nil;
                NSArray<NSDictionary *> *outElements = confirmed;
                if ([args[@"compressAx"] isKindOfClass:NSNumber.class] && [args[@"compressAx"] boolValue]) {
                    outElements = CompressAxTreeNodes(confirmed, &axStats);
                } else {
                    (void)CompressAxTreeNodes(confirmed, &axStats);
                }
                uint64_t axRev = 0;
                NSDictionary *axDiff = ComputeAxIncrementalDiff(running.processIdentifier, outElements, &axRev);
                NSMutableDictionary *stateOut = [@{@"app": appDict, @"windowId": window[@"windowId"], @"bounds": window[@"bounds"], @"screenshot": image,
                    @"treeTruncated": ((truncated || confirmedTruncated) ? @YES : @NO), @"loading": (busy ? @YES : @NO), @"observationChanged": (changed ? @YES : @NO), @"elements": outElements,
                    @"axRevision": @(axRev),
                    @"secureInputActive": secure[@"active"]} mutableCopy];
                if (axStats) stateOut[@"axCompression"] = axStats;
                if ([args[@"incrementalAx"] isKindOfClass:NSNumber.class] && [args[@"incrementalAx"] boolValue] && axDiff) {
                    stateOut[@"axDiff"] = axDiff;
                }
                if (windowTitle.length) stateOut[@"windowTitle"] = windowTitle;
                if (secure[@"pid"]) stateOut[@"secureInputPid"] = secure[@"pid"];
                return stateOut;
            } @catch (NSException *error) {
                NSArray *transient = @[@"Approved window moved during capture; request fresh state", @"Approved capture window changed",
                    @"Approved app state changed during capture; request fresh state",
                    @"Focused accessibility window changed", @"Approved window could not be identified uniquely; no desktop fallback was captured"];
                if (![error.name isEqualToString:@"ComputerUse"] || ![transient containsObject:error.reason] || CFAbsoluteTimeGetCurrent() >= retryUntil) @throw;
                // A read can safely retry; the preceding input is never repeated.
                Pause(0.1);
            }
        }
    } @finally { CFRelease(app); }
}

@interface DisplayFrameCapture : NSObject <SCStreamOutput, SCStreamDelegate>
@property(nonatomic) SCStream *stream;
@property(nonatomic) CGImageRef image;
@property(nonatomic) NSError *error;
@property(nonatomic) BOOL done;
@property(nonatomic) BOOL stopped;
@end
@implementation DisplayFrameCapture
- (void)dealloc {
    if (_image) { CGImageRelease(_image); _image = NULL; }
}
- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error { (void)stream; self.error = error; self.done = YES; }
- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)buffer ofType:(SCStreamOutputType)type {
    (void)stream;
    if (type != SCStreamOutputTypeScreen || self.done || !CMSampleBufferIsValid(buffer)) return;
    CVPixelBufferRef pixels = CMSampleBufferGetImageBuffer(buffer);
    if (!pixels) return;
    NSArray *attachments = (__bridge NSArray *)CMSampleBufferGetSampleAttachmentsArray(buffer, false);
    if (attachments.count && [attachments[0][SCStreamFrameInfoStatus] integerValue] != SCFrameStatusComplete) return;
    CIImage *ci = [CIImage imageWithCVPixelBuffer:pixels];
    CGImageRef cg = [SharedCIContext() createCGImage:ci fromRect:ci.extent];
    if (!cg) return;
    _image = cg;
    self.done = YES;
}
@end

static CGImageRef CaptureDisplayCGImage(SCDisplay *display, NSArray<SCWindow *> *excludedWindows, double targetWidth, double targetHeight) {
    SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:display excludingWindows:excludedWindows];
    SCStreamConfiguration *config = [SCStreamConfiguration new];
    config.width = ((NSUInteger)fmax(2.0, round(targetWidth))) & ~(NSUInteger)1;
    config.height = ((NSUInteger)fmax(2.0, round(targetHeight))) & ~(NSUInteger)1;
    config.pixelFormat = kCVPixelFormatType_32BGRA;
    config.showsCursor = NO;
    config.queueDepth = 3;
    config.minimumFrameInterval = CMTimeMake(1, 30);
    config.capturesAudio = NO;
    // A one-shot observation only needs one composited frame. Starting a second
    // stream here can stall for seconds if the resident stream is also starting.
    if (@available(macOS 14.0, *)) {
        __block id snapshot = nil;
        __block BOOL completed = NO;
        [SCScreenshotManager captureImageWithFilter:filter configuration:config completionHandler:^(CGImageRef image, NSError *error) {
            id result = error ? nil : (__bridge id)image;
            dispatch_async(dispatch_get_main_queue(), ^{
                snapshot = result;
                completed = YES;
            });
        }];
        WaitUntil(^BOOL { return completed; }, 1.2);
        if (!snapshot) Fail(@"ScreenCaptureKit could not capture the current desktop");
        return CGImageRetain((__bridge CGImageRef)snapshot);
    }
    DisplayFrameCapture *capture = [DisplayFrameCapture new];
    capture.stream = [[SCStream alloc] initWithFilter:filter configuration:config delegate:capture];
    NSError *outputError = nil;
    if (![capture.stream addStreamOutput:capture type:SCStreamOutputTypeScreen sampleHandlerQueue:dispatch_get_main_queue() error:&outputError]) {
        Fail(@"ScreenCaptureKit desktop display output could not be attached");
    }
    [capture.stream startCaptureWithCompletionHandler:^(NSError *error) {
        if (error) dispatch_async(dispatch_get_main_queue(), ^{ capture.error = error; capture.done = YES; });
    }];
    @try { WaitUntil(^BOOL { return capture.done; }, 5); }
    @finally {
        [capture.stream stopCaptureWithCompletionHandler:^(NSError *error) { (void)error; dispatch_async(dispatch_get_main_queue(), ^{ capture.stopped = YES; }); }];
        double limit = CFAbsoluteTimeGetCurrent() + 0.35;
        while (!capture.stopped && CFAbsoluteTimeGetCurrent() < limit) {
            [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
        }
    }
    if (capture.error || !capture.image) {
        if (capture.error && [NSProcessInfo.processInfo.environment[@"KLAUS_COMPUTER_USE_DIAGNOSTICS"] isEqualToString:@"1"]) {
            fprintf(stderr, "fallback SCStream capture error: %s\n", capture.error.description.UTF8String);
        }
        Fail(@"ScreenCaptureKit desktop display capture failed");
    }
    return CGImageRetain(capture.image);
}

static void DrawCompositedCursor(CGContextRef ctx, CGFloat px, CGFloat pyQuartz, size_t dstH) {
    CGFloat s = (CGFloat)fmax(16.0, fmin(24.0, (double)dstH * 0.025)) / 20.0;
    CGContextSaveGState(ctx);
    // Subtle high-contrast amber ring around exact hotspot tip (unfilled so underlying text stays legible).
    CGFloat ringR = 4.5 * s;
    CGContextSetRGBStrokeColor(ctx, 0.96, 0.62, 0.04, 0.92);
    CGContextSetLineWidth(ctx, fmax(1.4, 1.6 * s));
    CGContextStrokeEllipseInRect(ctx, CGRectMake(px - ringR, pyQuartz - ringR, ringR * 2.0, ringR * 2.0));

    // Crisp classic arrow pointer anchored at (px, pyQuartz) in Quartz bottom-left coordinates.
    const CGPoint pts[7] = {
        { px + 0.0 * s,  pyQuartz - 0.0 * s },
        { px + 0.0 * s,  pyQuartz - 17.5 * s },
        { px + 4.2 * s,  pyQuartz - 13.6 * s },
        { px + 7.4 * s,  pyQuartz - 20.0 * s },
        { px + 10.0 * s, pyQuartz - 18.8 * s },
        { px + 6.9 * s,  pyQuartz - 12.5 * s },
        { px + 12.6 * s, pyQuartz - 12.5 * s },
    };
    CGMutablePathRef arrow = CGPathCreateMutable();
    CGPathMoveToPoint(arrow, NULL, pts[0].x, pts[0].y);
    for (int i = 1; i < 7; i++) CGPathAddLineToPoint(arrow, NULL, pts[i].x, pts[i].y);
    CGPathCloseSubpath(arrow);

    CGColorSpaceRef shadowCs = CGColorSpaceCreateDeviceRGB();
    const CGFloat shadowComponents[4] = { 0.0, 0.0, 0.0, 0.42 };
    CGColorRef shadowColor = CGColorCreate(shadowCs, shadowComponents);
    CGContextSetShadowWithColor(ctx, CGSizeMake(0.8 * s, -1.2 * s), 2.5 * s, shadowColor);
    CGColorRelease(shadowColor);
    CGColorSpaceRelease(shadowCs);

    CGContextAddPath(ctx, arrow);
    CGContextSetLineJoin(ctx, kCGLineJoinRound);
    CGContextSetLineCap(ctx, kCGLineCapRound);
    CGContextSetLineWidth(ctx, fmax(2.0, 2.6 * s));
    CGContextSetRGBStrokeColor(ctx, 0.06, 0.09, 0.16, 0.96);
    CGContextSetRGBFillColor(ctx, 1.0, 1.0, 1.0, 0.98);
    CGContextDrawPath(ctx, kCGPathFillStroke);
    CGPathRelease(arrow);
    CGContextRestoreGState(ctx);
}

// Render both overview variants with the same residual privacy mask as the main frame.
static void DrawDisplayThumbnail(CGContextRef ctx, CGRect box, SCDisplay *display, CGImageRef image,
                                 NSArray<NSValue *> *redactions) {
    CGContextDrawImage(ctx, box, image);
    CGRect frame = display.frame;
    CGFloat sx = box.size.width / frame.size.width, sy = box.size.height / frame.size.height;
    CGContextSetRGBFillColor(ctx, 0.07, 0.08, 0.10, 1.0);
    for (NSValue *value in redactions) {
        CGRect hit = CGRectIntersection(frame, NSRectToCGRect(value.rectValue));
        if (CGRectIsEmpty(hit)) continue;
        CGContextFillRect(ctx, CGRectIntegral(CGRectMake(
            box.origin.x + (hit.origin.x - frame.origin.x) * sx,
            box.origin.y + (CGRectGetMaxY(frame) - CGRectGetMaxY(hit)) * sy,
            hit.size.width * sx, hit.size.height * sy)));
    }
}

static NSDictionary *DesktopState(NSDictionary *args) {
    Permissions(YES);
    double captureStartedMs = NowMs();
    CaptureOptions options = CaptureOptionsFromArgs(args, YES);
    BOOL useResident = RunningSessionLoop || ([args[@"useResidentPool"] isKindOfClass:NSNumber.class] && [args[@"useResidentPool"] boolValue]);
    // Take a fresh post-activation snapshot, even if static content hasn't
    // produced a new dirty frame. Re-enumerate window exclusions at the same time.
    if (@available(macOS 14.0, *)) {
        if ([args[@"requireFreshWindow"] boolValue]) useResident = NO;
    }
    BOOL allowCachedContent = useResident && !([args[@"refreshContent"] isKindOfClass:NSNumber.class] && [args[@"refreshContent"] boolValue]);
    if (useResident && !DisplayPool) DisplayPool = [ResidentDisplayPool new];
    __block SCShareableContent *content = nil;
    if (useResident && DisplayPool) {
        content = [DisplayPool shareableContentAllowingCache:allowCachedContent];
    } else {
        __block BOOL found = NO;
        __block NSError *failure = nil;
        [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:YES completionHandler:^(SCShareableContent *value, NSError *error) {
            dispatch_async(dispatch_get_main_queue(), ^{ content = value; failure = error; found = YES; });
        }];
        WaitUntil(^BOOL { return found; }, 4);
        if (failure || !content || !content.displays.count) Fail(@"ScreenCaptureKit could not enumerate visible displays");
    }

    CGPoint pointerLoc = CGPointZero;
    BOOL hasPointerLoc = NO;
    CGEventRef pointerProbe = CGEventCreate(NULL);
    if (pointerProbe) {
        pointerLoc = CGEventGetLocation(pointerProbe);
        hasPointerLoc = YES;
        CFRelease(pointerProbe);
    }
    CGDirectDisplayID mainDisplayId = CGMainDisplayID();
    NSMutableDictionary<NSNumber *, NSNumber *> *scaleByDisplayId = [NSMutableDictionary dictionary];
    for (NSScreen *scr in NSScreen.screens) {
        NSNumber *num = scr.deviceDescription[@"NSScreenNumber"];
        if ([num isKindOfClass:NSNumber.class]) {
            scaleByDisplayId[num] = @(scr.backingScaleFactor > 0 ? scr.backingScaleFactor : 1.0);
        }
    }

    NSMutableArray<SCDisplay *> *activeDisplays = [NSMutableArray array];
    NSMutableArray<NSDictionary *> *displayList = [NSMutableArray array];
    CGRect virtualBounds = CGRectNull;
    NSNumber *pointerDisplayId = nil;
    NSNumber *pointerDisplayIndex = nil;
    SCDisplay *pointerDisplay = nil;
    SCDisplay *primaryDisplay = nil;
    for (SCDisplay *display in content.displays) {
        if (activeDisplays.count >= 16) break;
        CGRect frame = display.frame;
        if (CGRectIsEmpty(frame) || frame.size.width < 1 || frame.size.height < 1) continue;
        NSUInteger idx = activeDisplays.count;
        [activeDisplays addObject:display];
        virtualBounds = CGRectIsNull(virtualBounds) ? frame : CGRectUnion(virtualBounds, frame);
        BOOL isPrimary = (display.displayID == mainDisplayId);
        if (isPrimary && !primaryDisplay) primaryDisplay = display;
        BOOL isPointer = hasPointerLoc && CGRectContainsPoint(frame, pointerLoc);
        if (isPointer && !pointerDisplay) {
            pointerDisplay = display;
            pointerDisplayId = @(display.displayID);
            pointerDisplayIndex = @(idx);
        }
        NSNumber *scaleFactor = scaleByDisplayId[@(display.displayID)] ?: @1.0;
        [displayList addObject:@{
            @"id": @(display.displayID),
            @"index": @(idx),
            @"bounds": Rectangle(frame),
            @"width": @((NSInteger)llround(frame.size.width)),
            @"height": @((NSInteger)llround(frame.size.height)),
            @"scaleFactor": scaleFactor,
            @"isPrimary": isPrimary ? @YES : @NO,
            @"isPointerDisplay": isPointer ? @YES : @NO,
        }];
    }
    if (!activeDisplays.count || CGRectIsNull(virtualBounds)) Fail(@"No active displays are available");
    if (!pointerDisplay) {
        pointerDisplay = primaryDisplay ?: activeDisplays.firstObject;
        if (pointerDisplay) {
            pointerDisplayId = @(pointerDisplay.displayID);
            pointerDisplayIndex = @([activeDisplays indexOfObject:pointerDisplay]);
        }
    }
    NSInteger sourceWidth = (NSInteger)fmax(1.0, llround(virtualBounds.size.width));
    NSInteger sourceHeight = (NSInteger)fmax(1.0, llround(virtualBounds.size.height));
    if ((double)sourceWidth * (double)sourceHeight > 32000000.0) Fail(@"Desktop virtual geometry exceeds its limit");

    SCDisplay *anchoredDisplay = nil;
    if ([args[@"displayId"] isKindOfClass:NSNumber.class]) {
        uint32_t requestedId = [args[@"displayId"] unsignedIntValue];
        for (SCDisplay *d in activeDisplays) {
            if (d.displayID == requestedId) { anchoredDisplay = d; break; }
        }
    } else if ([args[@"viewMode"] isKindOfClass:NSString.class]
        && [((NSString *)args[@"viewMode"]) isEqualToString:@"active_display"]) {
        anchoredDisplay = pointerDisplay ?: primaryDisplay ?: activeDisplays.firstObject;
    }

    pid_t selfPid = getpid();
    BOOL excludeHostUi = !([args[@"includeHostUi"] isKindOfClass:NSNumber.class] && [args[@"includeHostUi"] boolValue]);

    // Cache pid -> bundleId map for 250 ms to avoid scanning 150+ NSRunningApplications per frame.
    static NSDictionary<NSNumber *, NSString *> *CachedBundleByPid = nil;
    static double CachedBundleByPidAt = 0;
    double nowWall = CFAbsoluteTimeGetCurrent();
    if (!CachedBundleByPid || (nowWall - CachedBundleByPidAt) > 0.25) {
        NSMutableDictionary<NSNumber *, NSString *> *freshMap = [NSMutableDictionary dictionary];
        for (NSRunningApplication *ra in NSWorkspace.sharedWorkspace.runningApplications) {
            if (ra.processIdentifier > 0 && ra.bundleIdentifier.length) freshMap[@(ra.processIdentifier)] = ra.bundleIdentifier;
        }
        CachedBundleByPid = freshMap;
        CachedBundleByPidAt = nowWall;
    }
    // Use live CGWindowListCopyWindowInfo (~1 ms) in authoritative front-to-back z-order for
    // both live host-overlay cache invalidation and z-order-aware privacy redaction.
    pid_t hostPid = HostPid();
    NSSet<NSNumber *> *explicitExcludedIds = CopyExcludedWindowIds();
    NSArray *liveWindowInfos = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
    {
        NSMutableSet<NSNumber *> *cachedWinIds = [NSMutableSet setWithCapacity:content.windows.count];
        for (SCWindow *win in content.windows) [cachedWinIds addObject:@(win.windowID)];
        BOOL missingLiveExcluded = NO;
        for (NSDictionary *info in liveWindowInfos) {
            CGWindowID wid = [info[(__bridge NSString *)kCGWindowNumber] unsignedIntValue];
            if (wid == kCGNullWindowID || [cachedWinIds containsObject:@(wid)]) continue;
            pid_t ownerPid = (pid_t)[info[(__bridge NSString *)kCGWindowOwnerPID] intValue];
            NSString *title = Text(info[(__bridge NSString *)kCGWindowName]);
            NSString *bundleId = CachedBundleByPid[@(ownerPid)] ?: @"";
            NSString *ownerName = Text(info[(__bridge NSString *)kCGWindowOwnerName]);
            BOOL isHost = excludeHostUi && (
                ownerPid == selfPid
                || [explicitExcludedIds containsObject:@(wid)]
                || ((ownerPid == Parent || ownerPid == hostPid) && IsHostOverlayTitle(title))
            );
            BOOL isPriv = IsPrivacyProtectedBundleId(bundleId)
                || IsPrivacyProtectedBundleId(ownerName)
                || IsPrivateBrowsingTitleForBundle(title, bundleId);
            if (isHost || isPriv) {
                missingLiveExcluded = YES;
                break;
            }
        }
        if (missingLiveExcluded && DisplayPool) {
            content = [DisplayPool shareableContentAllowingCache:NO];
        }
    }
    NSMutableArray<SCWindow *> *excludedOverlays = [NSMutableArray array];
    NSMutableSet<NSNumber *> *scExcludedPrivacyIds = [NSMutableSet set];
    NSMutableArray<NSValue *> *scExcludedPrivacyFrames = [NSMutableArray array];
    for (SCWindow *win in content.windows) {
        BOOL isPriv = NO;
        if (ShouldExcludeSCWindow(win, excludeHostUi, explicitExcludedIds, &isPriv)) {
            [excludedOverlays addObject:win];
            if (isPriv && win.windowID != kCGNullWindowID) {
                [scExcludedPrivacyIds addObject:@(win.windowID)];
                if (!CGRectIsEmpty(win.frame)) {
                    [scExcludedPrivacyFrames addObject:[NSValue valueWithRect:NSRectFromCGRect(win.frame)]];
                }
            }
        }
    }
    NSUInteger visibleProtectedWindowCount = 0;
    // Filter out privacy windows already excluded cleanly by SCContentFilter so we never paint
    // black rectangles over foreground windows, while preserving z-order redaction for any
    // residual protected window that ScreenCaptureKit did not enumerate.
    NSMutableArray *residualPrivacyInfos = [NSMutableArray arrayWithCapacity:liveWindowInfos.count];
    for (NSDictionary *info in liveWindowInfos) {
        CGWindowID wid = [info[(__bridge NSString *)kCGWindowNumber] unsignedIntValue];
        if (wid != kCGNullWindowID && [scExcludedPrivacyIds containsObject:@(wid)]) continue;
        [residualPrivacyInfos addObject:info];
    }
    NSMutableArray<NSValue *> *redactionRects = CollectVisiblePrivacyRedactionRectsFromInfos(
        residualPrivacyInfos,
        CachedBundleByPid,
        selfPid,
        hostPid,
        &visibleProtectedWindowCount
    );

    NSDictionary *secure = SecureInputStatusEx(NO);
    BOOL secureInputRedacted = [secure[@"active"] boolValue];

    double waitAfterMs = [args[@"waitTimestampMs"] isKindOfClass:NSNumber.class] ? [args[@"waitTimestampMs"] doubleValue] : 0.0;
    BOOL liveMode = !([args[@"captureMode"] isKindOfClass:NSString.class] && [args[@"captureMode"] isEqualToString:@"warmupIdle"]);
    BOOL requireNewFrame = [args[@"requireNewFrame"] isKindOfClass:NSNumber.class] ? [args[@"requireNewFrame"] boolValue] : NO;

    BOOL usedResidentAny = NO;
    uint64_t latestFrameSeq = 0;
    double latestFrameAgeMs = 0.0;
    NSMutableArray *thumbnailDisplays = [NSMutableArray array];
    NSMutableDictionary<NSNumber *, id> *capturedImagesByDisplayId = [NSMutableDictionary dictionary];

    CGRect cropRect = anchoredDisplay ? anchoredDisplay.frame : virtualBounds;
    BOOL hasSubBounds = (anchoredDisplay != nil);
    if (options.hasCrop) {
        double cx = virtualBounds.origin.x + options.cropFraction.origin.x * virtualBounds.size.width;
        double cy = virtualBounds.origin.y + options.cropFraction.origin.y * virtualBounds.size.height;
        double cw = fmax(1.0, options.cropFraction.size.width * virtualBounds.size.width);
        double ch = fmax(1.0, options.cropFraction.size.height * virtualBounds.size.height);
        cropRect = CGRectIntersection(virtualBounds, CGRectMake(cx, cy, cw, ch));
        if (CGRectIsEmpty(cropRect)) cropRect = anchoredDisplay ? anchoredDisplay.frame : virtualBounds;
        hasSubBounds = YES;
    }
    double outputLimit = options.hasCrop
        ? fmin(options.maxDimension, DefaultObservationMaxDimension)
        : options.maxDimension;
    double longEdge = fmax(cropRect.size.width, cropRect.size.height);
    double scale = longEdge > outputLimit ? (outputLimit / longEdge) : 1.0;
    size_t dstW = (size_t)fmax(1.0, floor(cropRect.size.width * scale));
    size_t dstH = (size_t)fmax(1.0, floor(cropRect.size.height * scale));
    double scaleX = (double)dstW / cropRect.size.width;
    double scaleY = (double)dstH / cropRect.size.height;

    CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
    CGContextRef ctx = CGBitmapContextCreate(NULL, dstW, dstH, 8, dstW * 4, cs,
        kCGImageAlphaPremultipliedFirst | kCGBitmapByteOrder32Little);
    CGColorSpaceRelease(cs);
    if (!ctx) Fail(@"Desktop screenshot context allocation failed");
    NSData *encoded = nil;
    NSData *lumaGrid = nil;
    NSDictionary *pointerMeta = nil;
    NSUInteger redactedCount = 0;
    NSDictionary *vtMeta = nil;
    NSString *encoderBackend = @"imageio_jpeg";
    double encodeElapsedMs = 0;
    @try {
        CGContextSetRGBFillColor(ctx, 0.05, 0.06, 0.08, 1.0);
        CGContextFillRect(ctx, CGRectMake(0, 0, (CGFloat)dstW, (CGFloat)dstH));
        CGContextSetInterpolationQuality(ctx, kCGInterpolationLow);
        if (secureInputRedacted) {
            // Secure input is active: do NOT read display pixels; return a solid redacted frame.
            redactedCount += 1;
        } else {
        for (SCDisplay *display in activeDisplays) {
            Check();
            BOOL overviewOnly = !CGRectIntersectsRect(display.frame, cropRect);
            if (overviewOnly && (!anchoredDisplay || options.hasCrop)) continue;
            BOOL singleExactFit = (activeDisplays.count == 1 && !options.hasCrop && !anchoredDisplay);
            double capW = singleExactFit ? (double)dstW : fmax(1.0, fmin(4096.0, display.frame.size.width * scaleX));
            double capH = singleExactFit ? (double)dstH : fmax(1.0, fmin(4096.0, display.frame.size.height * scaleY));
            if (overviewOnly) {
                capW = 220;
                capH = 128;
            }
            CGImageRef dispImage = NULL;
            NSInteger captureFps = [args[@"captureFps"] isKindOfClass:NSNumber.class]
                ? (NSInteger)Numeric(args[@"captureFps"], 1, 120)
                : 60;
            if (useResident && DisplayPool) {
                if (requireNewFrame && LastDeliveredDesktopFrameSeq > 0) {
                    double freshDeadline = CFAbsoluteTimeGetCurrent() + 0.025;
                    while (CFAbsoluteTimeGetCurrent() < freshDeadline) {
                        if ([DisplayPool latestSequenceForDisplayId:display.displayID] > LastDeliveredDesktopFrameSeq) break;
                        HighResSleepSeconds(0.00025);
                    }
                }
                BOOL residentHit = NO;
                uint64_t seq = 0;
                double age = 0;
                dispImage = [DisplayPool copyImageForDisplay:display excludingWindows:excludedOverlays targetWidth:capW targetHeight:capH waitAfterMs:waitAfterMs liveMode:liveMode captureFps:captureFps usedResident:&residentHit frameSequence:&seq frameAgeMs:&age];
                // A launch can leave an unchanged frame from the previous app in the pool.
                if (dispImage && [args[@"requireFreshWindow"] boolValue] && waitAfterMs > 0 && NowMs() - age < waitAfterMs) {
                    CGImageRelease(dispImage);
                    dispImage = NULL;
                }
                if (dispImage) {
                    if (residentHit) usedResidentAny = YES;
                    if (seq > latestFrameSeq) latestFrameSeq = seq;
                    latestFrameAgeMs = age;
                }
            }
            if (!dispImage) {
                dispImage = CaptureDisplayCGImage(display, excludedOverlays, capW, capH);
            }
            @try {
                CGFloat drawX = (CGFloat)((display.frame.origin.x - cropRect.origin.x) * scaleX);
                CGFloat drawW = (CGFloat)(display.frame.size.width * scaleX);
                CGFloat drawH = (CGFloat)(display.frame.size.height * scaleY);
                CGFloat drawY = (CGFloat)dstH - (CGFloat)(((display.frame.origin.y + display.frame.size.height) - cropRect.origin.y) * scaleY);
                if (!overviewOnly) CGContextDrawImage(ctx, CGRectMake(drawX, drawY, drawW, drawH), dispImage);
                if (activeDisplays.count > 1 || ([args[@"includeThumbnailStrip"] isKindOfClass:NSNumber.class] && [args[@"includeThumbnailStrip"] boolValue])) {
                    capturedImagesByDisplayId[@(display.displayID)] = (__bridge_transfer id)CGImageRetain(dispImage);
                }
            } @finally {
                CGImageRelease(dispImage);
            }
        }
        BOOL paintedAnyRedaction = NO;
        for (NSValue *val in redactionRects) {
            CGRect r = NSRectToCGRect(val.rectValue);
            CGRect hit = CGRectIntersection(r, cropRect);
            if (CGRectIsEmpty(hit)) continue;
            CGFloat rx = (CGFloat)((hit.origin.x - cropRect.origin.x) * scaleX);
            CGFloat rw = (CGFloat)(hit.size.width * scaleX);
            CGFloat rh = (CGFloat)(hit.size.height * scaleY);
            CGFloat ry = (CGFloat)dstH - (CGFloat)(((hit.origin.y + hit.size.height) - cropRect.origin.y) * scaleY);
            CGContextSetRGBFillColor(ctx, 0.07, 0.08, 0.10, 1.0);
            CGContextFillRect(ctx, CGRectMake(rx, ry, rw, rh));
            paintedAnyRedaction = YES;
        }
        NSUInteger scExcludedInCrop = 0;
        for (NSValue *val in scExcludedPrivacyFrames) {
            if (CGRectIntersectsRect(NSRectToCGRect(val.rectValue), cropRect)) {
                scExcludedInCrop += 1;
            }
        }
        if (paintedAnyRedaction || scExcludedInCrop > 0) {
            NSUInteger totalProtected = scExcludedInCrop + (paintedAnyRedaction ? visibleProtectedWindowCount : 0);
            redactedCount = totalProtected > 0 ? totalProtected : 1;
        }
        BOOL includeCursor = [args[@"includeCursor"] isKindOfClass:NSNumber.class]
            ? [args[@"includeCursor"] boolValue]
            : YES;
        BOOL pointerRedacted = NO;
        if (hasPointerLoc) {
            for (NSValue *val in redactionRects) {
                if (CGRectContainsPoint(NSRectToCGRect(val.rectValue), pointerLoc)) {
                    pointerRedacted = YES;
                    break;
                }
            }
        }
        BOOL pointerInCrop = hasPointerLoc && !pointerRedacted && CGRectContainsPoint(cropRect, pointerLoc);
        double pointerPixelX = 0.0, pointerPixelY = 0.0;
        BOOL cursorComposited = NO;
        if (pointerInCrop) {
            pointerPixelX = (pointerLoc.x - cropRect.origin.x) * scaleX;
            pointerPixelY = (pointerLoc.y - cropRect.origin.y) * scaleY;
            if (includeCursor) {
                DrawCompositedCursor(ctx, (CGFloat)pointerPixelX, (CGFloat)dstH - (CGFloat)pointerPixelY, dstH);
                cursorComposited = YES;
            }
        }
        BOOL compositeMultiDisplayOverlay = activeDisplays.count > 1 && capturedImagesByDisplayId.count == activeDisplays.count
            && dstW >= 30 + 14 * activeDisplays.count && dstH >= 116
            && !([args[@"separateThumbnailStrip"] isKindOfClass:NSNumber.class] && [args[@"separateThumbnailStrip"] boolValue]);
        if (compositeMultiDisplayOverlay) {
            // Composite a compact red-bordered multi-display overview strip inside the single primary frame
            // so callers never pay for a second Base64 JPEG attachment.
            CGFloat thumbW = floor(fmin(fmin(144.0, fmax(72.0, ((CGFloat)dstW * 0.28) / activeDisplays.count)),
                ((CGFloat)dstW - 30.0 - 6.0 * (activeDisplays.count - 1)) / activeDisplays.count));
            CGFloat thumbH = round(thumbW * 0.58);
            CGFloat gap = 6.0, pad = 6.0;
            CGFloat stripW = (CGFloat)activeDisplays.count * thumbW + (CGFloat)(activeDisplays.count - 1) * gap + pad * 2.0;
            CGFloat stripH = thumbH + pad * 2.0;
            CGFloat originX = fmax(8.0, (CGFloat)dstW - stripW - 10.0);
            CGFloat originY = 10.0;
            CGContextSetRGBFillColor(ctx, 0.06, 0.07, 0.09, 0.86);
            CGContextFillRect(ctx, CGRectMake(originX, originY, stripW, stripH));
            for (NSUInteger i = 0; i < activeDisplays.count; i++) {
                SCDisplay *d = activeDisplays[i];
                CGFloat ox = originX + pad + (CGFloat)i * (thumbW + gap);
                CGRect box = CGRectMake(ox, originY + pad, thumbW, thumbH);
                id imgObj = capturedImagesByDisplayId[@(d.displayID)];
                DrawDisplayThumbnail(ctx, box, d, (__bridge CGImageRef)imgObj, redactionRects);
                CGRect pixelRect = CGRectMake(ox, dstH - CGRectGetMaxY(box), thumbW, thumbH);
                [thumbnailDisplays addObject:@{ @"displayId": @(d.displayID), @"desktopBounds": Rectangle(d.frame),
                    @"thumbnailPixelRect": Rectangle(pixelRect) }];
                if (pointerDisplayId && d.displayID == [pointerDisplayId unsignedIntValue]) {
                    CGContextSetRGBStrokeColor(ctx, 0.94, 0.27, 0.27, 1.0);
                    CGContextSetLineWidth(ctx, 3.0);
                    CGContextStrokeRect(ctx, CGRectInset(box, 1.5, 1.5));
                }
            }
        }
        if (hasPointerLoc && !pointerRedacted) {
            // Stash pointer metadata on a local dictionary returned below via args-independent capture.
            NSMutableDictionary *ptr = [@{
                @"screenX": @(pointerLoc.x),
                @"screenY": @(pointerLoc.y),
                @"composited": @(cursorComposited),
            } mutableCopy];
            if (pointerInCrop) {
                ptr[@"pixelX"] = @(llround(pointerPixelX));
                ptr[@"pixelY"] = @(llround(pointerPixelY));
            }
            pointerMeta = ptr;
        }
        } // end !secureInputRedacted
        if (latestFrameSeq > LastDeliveredDesktopFrameSeq) {
            LastDeliveredDesktopFrameSeq = latestFrameSeq;
        }
        lumaGrid = ComputeLumaGridRawBGRA((const uint8_t *)CGBitmapContextGetData(ctx), dstW, dstH, CGBitmapContextGetBytesPerRow(ctx));
        CGImageRef composed = CGBitmapContextCreateImage(ctx);
        if (!composed) Fail(@"Desktop screenshot composition failed");
        double encodeStartMs = NowMs();
        encoderBackend = @"imageio_jpeg";
        @try {
            if (!secureInputRedacted && ActiveReviewRecorder && ActiveReviewRecorder.recording) {
                uint64_t beforeVtBytes = ActiveReviewRecorder.vtEncodedBytesTotal;
                double beforeVtMs = ActiveReviewRecorder.vtEncodeMsTotal;
                if ([ActiveReviewRecorder appendCGImage:composed] && ActiveReviewRecorder.usesPersistentVtPassthrough) {
                    vtMeta = @{
                        @"vtEncodedBytes": @(ActiveReviewRecorder.vtEncodedBytesTotal - beforeVtBytes),
                        @"vtEncodeMs": @(round((ActiveReviewRecorder.vtEncodeMsTotal - beforeVtMs) * 100.0) / 100.0),
                        @"vtSessionReused": ((ActiveReviewRecorder.vtSessionReused || ActiveReviewRecorder.frameCount > 1) ? @YES : @NO),
                        @"codec": @"h264",
                        @"consumedByReviewMp4": @YES,
                    };
                }
            }
            double quality = options.jpegQuality > 0 ? options.jpegQuality : ObservationJpegQuality;
            encoded = EncodeJpegFastImageIO(composed, quality);
            if (!encoded.length) {
                NSBitmapImageRep *bitmap = [[NSBitmapImageRep alloc] initWithCGImage:composed];
                encoded = [bitmap representationUsingType:NSBitmapImageFileTypeJPEG properties:@{NSImageCompressionFactor: @(quality)}];
                encoderBackend = @"cpu_bitmap_jpeg";
            }
        } @finally {
            CGImageRelease(composed);
        }
        encodeElapsedMs = round((NowMs() - encodeStartMs) * 100.0) / 100.0;
    } @finally {
        CGContextRelease(ctx);
    }
    if (!encoded.length || encoded.length > 15 * 1024 * 1024) Fail(@"Desktop screenshot encoding failed");

    NSRunningApplication *front = NSWorkspace.sharedWorkspace.frontmostApplication;
    NSString *frontTitle = @"";
    CGWindowID frontWindowId = kCGNullWindowID;
    CGRect frontWindowBounds = CGRectNull;
    if (front) {
        for (NSDictionary *info in liveWindowInfos) {
            if ([info[(__bridge NSString *)kCGWindowOwnerPID] intValue] == front.processIdentifier
                && [info[(__bridge NSString *)kCGWindowLayer] integerValue] == 0) {
                NSString *t = Clean(info[(__bridge NSString *)kCGWindowName]);
                if (!frontTitle.length && t.length) frontTitle = t;
                CGRect b = CGRectZero;
                if (CGRectIsNull(frontWindowBounds)
                    && CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)info[(__bridge NSString *)kCGWindowBounds], &b)
                    && !CGRectIsEmpty(b) && b.size.width >= 20 && b.size.height >= 20) {
                    frontWindowId = (CGWindowID)[info[(__bridge NSString *)kCGWindowNumber] unsignedIntValue];
                    frontWindowBounds = b;
                }
                if (frontTitle.length && !CGRectIsNull(frontWindowBounds)) break;
            }
        }
    }
    id appPayload = NSNull.null;
    if (front && front.processIdentifier > 0 && front.localizedName.length) {
        NSMutableDictionary *frontDict = [Identity(front, front.localizedName) mutableCopy];
        if (frontTitle.length) frontDict[@"windowTitle"] = frontTitle;
        appPayload = frontDict;
    }
    NSMutableDictionary *shot = [@{
        @"data": [encoded base64EncodedStringWithOptions:0],
        @"mimeType": @"image/jpeg",
        @"width": @(dstW),
        @"height": @(dstH),
    } mutableCopy];
    if (hasSubBounds) shot[@"bounds"] = Rectangle(cropRect);
    if (lumaGrid.length == 32 * 18) shot[@"lumaGrid"] = [lumaGrid base64EncodedStringWithOptions:0];

    NSMutableDictionary *result = [@{
        @"app": appPayload,
        @"screenshot": shot,
        @"virtualBounds": Rectangle(virtualBounds),
        @"displays": displayList,
        @"sourceWidth": @(sourceWidth),
        @"sourceHeight": @(sourceHeight),
        @"secureInputActive": secure[@"active"],
        @"redactedForSecureInput": secureInputRedacted ? @YES : @NO,
        @"redactedWindowCount": @(redactedCount),
        @"usedResidentBuffer": (usedResidentAny ? @YES : @NO),
        @"frameSequence": @(latestFrameSeq),
        @"frameAgeMs": @(round(latestFrameAgeMs * 10.0) / 10.0),
        @"captureMs": @(round((NowMs() - captureStartedMs) * 100.0) / 100.0),
        @"encodeMs": @(encodeElapsedMs),
        @"encoderBackend": encoderBackend,
        @"captureFps": @([args[@"captureFps"] isKindOfClass:NSNumber.class] ? (NSInteger)Numeric(args[@"captureFps"], 1, 120) : 60),
        @"multiDisplayCompositedInFrame": @(thumbnailDisplays.count > 0),
        @"thumbnailDisplays": thumbnailDisplays,
        @"thumbnailDisplayIds": [thumbnailDisplays valueForKey:@"displayId"],
        @"videoToolboxAvailable": (ProbeVideoToolboxHardware() ? @YES : @NO),
        @"vtHardwareProbeCached": @YES,
    } mutableCopy];
    if (vtMeta) result[@"videoToolbox"] = vtMeta;
    if (pointerDisplayId) {
        uint32_t currentDispId = [pointerDisplayId unsignedIntValue];
        if (LastObservedPointerDisplayId != 0 && LastObservedPointerDisplayId != currentDispId) {
            result[@"displayChanged"] = @YES;
            result[@"previousPointerDisplayId"] = @(LastObservedPointerDisplayId);
        }
        LastObservedPointerDisplayId = currentDispId;
    }
    BOOL wantSeparateStrip = ([args[@"separateThumbnailStrip"] isKindOfClass:NSNumber.class] && [args[@"separateThumbnailStrip"] boolValue])
        || ([args[@"includeThumbnailStrip"] isKindOfClass:NSNumber.class] && [args[@"includeThumbnailStrip"] boolValue]);
    if (capturedImagesByDisplayId.count == activeDisplays.count && wantSeparateStrip && !thumbnailDisplays.count) {
        size_t thumbW = 220, thumbH = 128, gap = 8;
        size_t stripW = activeDisplays.count * thumbW + (activeDisplays.count > 1 ? (activeDisplays.count - 1) * gap : 0);
        CGColorSpaceRef stripCs = CGColorSpaceCreateDeviceRGB();
        CGContextRef stripCtx = CGBitmapContextCreate(NULL, stripW, thumbH, 8, stripW * 4, stripCs, kCGImageAlphaPremultipliedFirst | kCGBitmapByteOrder32Little);
        CGColorSpaceRelease(stripCs);
        if (stripCtx) {
            CGContextSetRGBFillColor(stripCtx, 0.08, 0.09, 0.11, 1.0);
            CGContextFillRect(stripCtx, CGRectMake(0, 0, (CGFloat)stripW, (CGFloat)thumbH));
            NSMutableArray *stripDisplays = [NSMutableArray array];
            for (NSUInteger i = 0; i < activeDisplays.count; i++) {
                SCDisplay *d = activeDisplays[i];
                CGFloat ox = (CGFloat)(i * (thumbW + gap));
                CGRect box = CGRectMake(ox, 0, (CGFloat)thumbW, (CGFloat)thumbH);
                id imgObj = capturedImagesByDisplayId[@(d.displayID)];
                if (imgObj) DrawDisplayThumbnail(stripCtx, box, d, (__bridge CGImageRef)imgObj, redactionRects);
                [stripDisplays addObject:@{@"displayId": @(d.displayID), @"desktopBounds": Rectangle(d.frame),
                    @"thumbnailPixelRect": Rectangle(box) }];
                if (pointerDisplayId && d.displayID == [pointerDisplayId unsignedIntValue]) {
                    CGContextSetRGBStrokeColor(stripCtx, 0.94, 0.27, 0.27, 1.0);
                    CGContextSetLineWidth(stripCtx, 4.0);
                    CGContextStrokeRect(stripCtx, CGRectInset(box, 2.0, 2.0));
                }
            }
            CGImageRef stripImg = CGBitmapContextCreateImage(stripCtx);
            CGContextRelease(stripCtx);
            if (stripImg) {
                NSBitmapImageRep *stripRep = [[NSBitmapImageRep alloc] initWithCGImage:stripImg];
                NSData *stripJpeg = [stripRep representationUsingType:NSBitmapImageFileTypeJPEG properties:@{NSImageCompressionFactor: @0.65}];
                CGImageRelease(stripImg);
                if (stripJpeg.length) {
                    result[@"thumbnailDisplays"] = stripDisplays;
                    result[@"thumbnailDisplayIds"] = [stripDisplays valueForKey:@"displayId"];
                    result[@"thumbnailStrip"] = @{
                        @"data": [stripJpeg base64EncodedStringWithOptions:0],
                        @"mimeType": @"image/jpeg",
                        @"width": @(stripW),
                        @"height": @(thumbH),
                        @"activeDisplayId": pointerDisplayId ?: @0,
                    };
                }
            }
        }
    }
    if (anchoredDisplay) result[@"activeDisplayId"] = @(anchoredDisplay.displayID);
    if (pointerDisplayId) result[@"pointerDisplayId"] = pointerDisplayId;
    if (pointerDisplayIndex) result[@"pointerDisplayIndex"] = pointerDisplayIndex;
    if (pointerMeta) result[@"pointer"] = pointerMeta;
    if (frontTitle.length) result[@"windowTitle"] = frontTitle;
    if (frontWindowId != kCGNullWindowID) result[@"foregroundWindowId"] = @(frontWindowId);
    if (!CGRectIsNull(frontWindowBounds)) result[@"foregroundWindowBounds"] = Rectangle(frontWindowBounds);
    if (secure[@"pid"]) result[@"secureInputPid"] = secure[@"pid"];
    if (!secureInputRedacted && !([args[@"includeSelectedText"] isKindOfClass:NSNumber.class] && ![args[@"includeSelectedText"] boolValue])) {
        static pid_t CachedSelPid = 0;
        static double CachedSelAt = 0;
        static NSString *CachedSelText = nil;
        pid_t frontPid = front ? front.processIdentifier : 0;
        double selNow = CFAbsoluteTimeGetCurrent();
        if (frontPid > 0) {
            if (frontPid != CachedSelPid || (selNow - CachedSelAt) >= 0.25) {
                CachedSelPid = frontPid;
                CachedSelAt = selNow;
                CachedSelText = FocusedSelectedTextForPid(frontPid);
            }
            if (CachedSelText.length) result[@"selectedText"] = CachedSelText;
        }
    }
    return result;
}
static id ResolveElement(AXUIElementRef app, id windowRoot, NSDictionary *expected, NSString *windowPath, BOOL checkValue) {
    NSString *path = Text(expected[@"path"]); NSArray *parts = [path componentsSeparatedByString:@"."];
    BOOL menu = [parts.firstObject isEqualToString:@"menubar"];
    if (!menu && ![parts.firstObject isEqualToString:windowPath]) Fail(@"Element belongs to a different window; request fresh state");
    id element = menu ? CopyAttribute(app, kAXMenuBarAttribute) : windowRoot;
    if (!IsElement(element)) Fail(@"Element root is no longer available");
    for (NSUInteger i = 1; i < parts.count; i++) {
        NSInteger index = [parts[i] integerValue]; NSArray *children = Children((__bridge AXUIElementRef)element, kAXChildrenAttribute);
        if (index < 0 || (NSUInteger)index >= children.count || !IsElement(children[(NSUInteger)index])) Fail(@"Element path is no longer available; request fresh state"); element = children[(NSUInteger)index];
    }
    NSDictionary *fresh = Describe((__bridge AXUIElementRef)element, path, 0);
    for (NSString *key in @[@"role", @"subrole", @"identifier", @"title", @"label", @"description"]) if (![Text(fresh[key]) isEqualToString:Text(expected[key])]) Fail(@"Element identity changed; request fresh state");
    if (checkValue && ![Text(fresh[@"value"]) isEqualToString:Text(expected[@"value"])]) Fail(@"Element value changed; request fresh state");
    if (expected[@"bounds"] && (!fresh[@"bounds"] || !SameRectangle(ReadRectangle(Dict(expected[@"bounds"])), ReadRectangle(Dict(fresh[@"bounds"]))))) Fail(@"Element position changed; request fresh state");
    if ([fresh[@"enabled"] isEqual:@NO]) Fail(@"The requested element is disabled"); return element;
}
static void Set(AXUIElementRef element, CFStringRef name, CFTypeRef value) {
    Check(); ActionStarted = YES; AXError error = AXUIElementSetAttributeValue(element, name, value); PostedAt = NowMs();
    if (error != kAXErrorSuccess) Fail([NSString stringWithFormat:@"Accessibility attribute write failed (%d)", (int)error]);
}
static inline void StampOwnEvent(CGEventRef event) {
    if (event) CGEventSetIntegerValueField(event, kCGEventSourceUserData, 0x4b4c4155);
}
static void PostEvent(CGEventRef event, NSRunningApplication *app, BOOL pointerChord) {
    if (!event) Fail(@"Native input event creation failed");
    @try {
        Foreground(app); StampOwnEvent(event); ActionStarted = YES;
        CGEventType type = CGEventGetType(event);
        // AppKit/Chromium route pointer events through WindowServer hit testing.
        // Ordinary keys use direct-to-PID delivery. Pointer chords share the
        // pointer event stream so their releases clear the same modifier state.
        if (!pointerChord && (type == kCGEventKeyDown || type == kCGEventKeyUp || type == kCGEventFlagsChanged)) CGEventPostToPid(app.processIdentifier, event);
        else CGEventPost(kCGHIDEventTap, event);
        PostedAt = NowMs();
    }
    @finally { CFRelease(event); }
}
static void Post(CGEventRef event, NSRunningApplication *app) { PostEvent(event, app, NO); }
static CGEventSourceRef EventSource(void) {
    if (!InputSource) InputSource = CGEventSourceCreate(kCGEventSourceStatePrivate);
    if (!InputSource) Fail(@"Native input event source creation failed");
    return InputSource;
}
static CGPoint InputPoint(NSDictionary *value, CGRect window) {
    CGPoint point = CGPointMake(Numeric(value[@"x"], -1000000, 1000000), Numeric(value[@"y"], -1000000, 1000000));
    if (!CGRectContainsPoint(window, point)) Fail(@"Input point is outside the approved window"); return point;
}
static CGPoint AppKitScreenPoint(CGPoint quartzPoint, CGFloat primaryDisplayHeight) {
    CGFloat height = primaryDisplayHeight > 0 ? primaryDisplayHeight : CGDisplayBounds(CGMainDisplayID()).size.height;
    if (height <= 0) height = NSScreen.screens.firstObject.frame.size.height;
    return NSMakePoint(quartzPoint.x, height - quartzPoint.y);
}
static BOOL IsClickThroughHostOverlay(NSDictionary *info, pid_t hostPid, pid_t helperPid) {
    if (!info) return NO;
    pid_t ownerPid = [info[(__bridge NSString *)kCGWindowOwnerPID] intValue];
    if (helperPid > 0 && ownerPid == helperPid) return YES;
    if (hostPid > 0 && ownerPid == hostPid) {
        NSString *title = Clean(info[(__bridge NSString *)kCGWindowName]);
        if (IsHostOverlayTitle(title)) return YES;
    }
    return NO;
}
static NSString *DescribePointerObstruction(
    NSArray<NSDictionary *> *onScreenInfos,
    pid_t targetPid,
    NSString *targetAppName,
    CGWindowID targetWindowId,
    CGWindowID hitWindowId,
    NSString *hitBundleId,
    pid_t hostPid
) {
    (void)targetWindowId;
    if (hitWindowId == kCGNullWindowID) {
        return @"Another window covers the requested point; read fresh app state";
    }
    NSDictionary *hitInfo = WindowInfoById(onScreenInfos, hitWindowId);
    pid_t hitPid = hitInfo ? [hitInfo[(__bridge NSString *)kCGWindowOwnerPID] intValue] : 0;
    NSString *ownerName = Clean(hitInfo[(__bridge NSString *)kCGWindowOwnerName]);
    NSString *windowTitle = Clean(hitInfo[(__bridge NSString *)kCGWindowName]);
    int layer = hitInfo ? [hitInfo[(__bridge NSString *)kCGWindowLayer] intValue] : 0;
    NSString *detail = nil;
    if ([hitBundleId isEqualToString:@"com.apple.dock"] || [ownerName isEqualToString:@"Dock"]) {
        detail = @"Dock";
    } else if (targetPid > 0 && hitPid == targetPid) {
        NSString *appLabel = Clean(targetAppName).length ? Clean(targetAppName) : (ownerName.length ? ownerName : @"the target application");
        detail = windowTitle.length
            ? [NSString stringWithFormat:@"%@ — \"%@\", window %u", appLabel, windowTitle, hitWindowId]
            : [NSString stringWithFormat:@"window %u of %@", hitWindowId, appLabel];
    } else if (hostPid > 0 && hitPid == hostPid) {
        detail = [NSString stringWithFormat:@"Klaus floating panel, window %u", hitWindowId];
    } else if (ownerName.length && layer != 0) {
        detail = [NSString stringWithFormat:@"floating window of %@, window %u", ownerName, hitWindowId];
    } else if (ownerName.length) {
        detail = [NSString stringWithFormat:@"%@, window %u", ownerName, hitWindowId];
    } else {
        detail = [NSString stringWithFormat:@"window %u", hitWindowId];
    }
    return [NSString stringWithFormat:@"Another window covers the requested point (%@); read fresh app state", detail];
}
static void VerifyPointerTarget(NSRunningApplication *app, CGWindowID expectedWindowId, CGRect windowBounds, CGPoint point) {
    Foreground(app);
    if (expectedWindowId == kCGNullWindowID) return;
    CGPoint probe = point;
    if (!CGRectIsEmpty(windowBounds) && windowBounds.size.width >= 1 && windowBounds.size.height >= 1) {
        probe.x = fmin(fmax(probe.x, CGRectGetMinX(windowBounds) + 0.25), CGRectGetMaxX(windowBounds) - 0.25);
        probe.y = fmin(fmax(probe.y, CGRectGetMinY(windowBounds) + 0.25), CGRectGetMaxY(windowBounds) - 0.25);
    }
    NSPoint appKitPoint = AppKitScreenPoint(probe, CGDisplayBounds(CGMainDisplayID()).size.height);
    NSArray<NSDictionary *> *onScreen = nil;
    NSInteger below = 0;
    pid_t helperPid = getpid();
    for (NSUInteger depth = 0; depth < 16; depth++) {
        NSInteger rawHit = [NSWindow windowNumberAtPoint:appKitPoint belowWindowWithWindowNumber:below];
        if (rawHit <= 0) break;
        CGWindowID hitWindowId = (CGWindowID)rawHit;
        if (hitWindowId == expectedWindowId) return;
        if (!onScreen) onScreen = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
        NSDictionary *hitInfo = WindowInfoById(onScreen, hitWindowId);
        if (IsClickThroughHostOverlay(hitInfo, Parent, helperPid)) {
            below = rawHit;
            continue;
        }
        pid_t hitPid = hitInfo ? [hitInfo[(__bridge NSString *)kCGWindowOwnerPID] intValue] : 0;
        NSString *hitBundleId = hitPid > 0 ? ([NSRunningApplication runningApplicationWithProcessIdentifier:hitPid].bundleIdentifier ?: @"") : @"";
        Fail(DescribePointerObstruction(onScreen, app.processIdentifier, app.localizedName ?: @"", expectedWindowId, hitWindowId, hitBundleId, Parent));
    }
    if (!onScreen) onScreen = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
    NSDictionary *targetInfo = WindowInfoById(onScreen, expectedWindowId);
    if (!targetInfo || !CGRectContainsPoint(WindowServerBounds(targetInfo), point)) {
        Fail(@"Approved window changed; read fresh app state before sending input");
    }
    Fail(DescribePointerObstruction(onScreen, app.processIdentifier, app.localizedName ?: @"", expectedWindowId, kCGNullWindowID, @"", Parent));
}
typedef struct {
    NSUInteger moveSteps;
    NSUInteger moveShortSteps;
    double moveStepDelay;
    NSUInteger dragSteps;
    double dragStepDelay;
    double settleDelay;
} KlausPointerPacing;
static KlausPointerPacing PointerPacingForSpeed(id rawSpeed) {
    NSString *speed = [rawSpeed isKindOfClass:NSString.class] ? [((NSString *)rawSpeed) lowercaseString] : @"fast";
    if ([speed isEqualToString:@"slow"] || [speed isEqualToString:@"deliberate"]) return (KlausPointerPacing){ 12, 4, 0.014, 16, 0.016, 0.015 };
    if ([speed isEqualToString:@"medium"] || [speed isEqualToString:@"balanced"]) return (KlausPointerPacing){ 6, 2, 0.008, 10, 0.010, 0.008 };
    return (KlausPointerPacing){ 0, 0, 0.0, 6, 0.004, 0.0 };
}
static void MovePointerSmooth(NSRunningApplication *app, CGPoint target, KlausPointerPacing pacing) {
    if (pacing.moveSteps == 0) return;
    CGEventRef probe = CGEventCreate(NULL);
    if (!probe) return;
    CGPoint start = CGEventGetLocation(probe);
    CFRelease(probe);
    double dx = target.x - start.x, dy = target.y - start.y;
    double dist = hypot(dx, dy);
    if (dist <= 1.0) return;
    NSUInteger logSteps = (NSUInteger)llround(4.0 + log2(1.0 + dist / 40.0) * 3.5);
    NSUInteger maxSteps = dist < 40.0 ? pacing.moveShortSteps : pacing.moveSteps;
    NSUInteger steps = logSteps < 2 ? 2 : (logSteps > maxSteps ? maxSteps : logSteps);
    for (NSUInteger step = 1; step < steps; step++) {
        Check();
        double t = (double)step / (double)steps;
        double inv = 1.0 - t;
        double eased = 1.0 - inv * inv * inv;
        CGPoint point = CGPointMake(start.x + dx * eased, start.y + dy * eased);
        Post(CGEventCreateMouseEvent(EventSource(), kCGEventMouseMoved, point, kCGMouseButtonLeft), app);
        Pause(pacing.moveStepDelay);
    }
}
static void Mouse(NSRunningApplication *app, CGWindowID expectedWindowId, CGRect windowBounds, CGPoint point, NSString *button, NSUInteger count, CGEventFlags flags, double duration, KlausPointerPacing pacing) {
    CGMouseButton btn = [button isEqualToString:@"right"] ? kCGMouseButtonRight : [button isEqualToString:@"middle"] ? kCGMouseButtonCenter : kCGMouseButtonLeft;
    CGEventType down = btn == kCGMouseButtonRight ? kCGEventRightMouseDown : btn == kCGMouseButtonCenter ? kCGEventOtherMouseDown : kCGEventLeftMouseDown;
    CGEventType up = btn == kCGMouseButtonRight ? kCGEventRightMouseUp : btn == kCGMouseButtonCenter ? kCGEventOtherMouseUp : kCGEventLeftMouseUp;
    KlausPointerPassthroughState ptState = KlausOverlayBeginPointerPassthrough(point.x, point.y);
    @try {
        VerifyPointerTarget(app, expectedWindowId, windowBounds, point);
        MovePointerSmooth(app, point, pacing);
        VerifyPointerTarget(app, expectedWindowId, windowBounds, point);
        Post(CGEventCreateMouseEvent(EventSource(), kCGEventMouseMoved, point, btn), app);
        for (NSUInteger i = 0; i < count; i++) {
            VerifyPointerTarget(app, expectedWindowId, windowBounds, point);
            CGEventRef press = CGEventCreateMouseEvent(EventSource(), down, point, btn); CGEventSetFlags(press, flags); CGEventSetIntegerValueField(press, kCGMouseEventClickState, (int64_t)i + 1); Post(press, app);
            @try { Pause(duration); }
            @finally { CGEventRef release = CGEventCreateMouseEvent(EventSource(), up, point, btn); if (release) { CGEventSetFlags(release, flags); CGEventSetIntegerValueField(release, kCGMouseEventClickState, (int64_t)i + 1); CGEventSetIntegerValueField(release, kCGEventSourceUserData, 0x4b4c4155); CGEventPost(kCGHIDEventTap, release); CFRelease(release); PostedAt = NowMs(); } }
        }
    } @finally {
        KlausOverlayEndPointerPassthrough(ptState);
    }
}
static NSDictionary *Keys(void) {
    return @{@"a": @0, @"s": @1, @"d": @2, @"f": @3, @"h": @4, @"g": @5, @"z": @6, @"x": @7, @"c": @8, @"v": @9, @"b": @11,
        @"q": @12, @"w": @13, @"e": @14, @"r": @15, @"y": @16, @"t": @17, @"1": @18, @"2": @19, @"3": @20, @"4": @21, @"6": @22,
        @"5": @23, @"=": @24, @"equal": @24, @"9": @25, @"7": @26, @"-": @27, @"minus": @27, @"8": @28, @"0": @29,
        @"]": @30, @"right_bracket": @30, @"o": @31, @"u": @32, @"[": @33, @"left_bracket": @33,
        @"i": @34, @"p": @35, @"return": @36, @"enter": @36, @"l": @37, @"j": @38, @"'": @39, @"apostrophe": @39, @"quote": @39,
        @"k": @40, @";": @41, @"semicolon": @41, @"\\": @42, @"backslash": @42, @",": @43, @"comma": @43,
        @"/": @44, @"slash": @44, @"n": @45, @"m": @46, @".": @47, @"period": @47, @"tab": @48, @"space": @49, @"spacebar": @49,
        @"`": @50, @"grave": @50, @"backquote": @50, @"backspace": @51, @"escape": @53, @"esc": @53,
        @"delete": @117, @"forwarddelete": @117, @"forward_delete": @117, @"home": @115, @"end": @119,
        @"pageup": @116, @"page_up": @116, @"pagedown": @121, @"page_down": @121,
        @"left": @123, @"arrow_left": @123, @"arrowleft": @123,
        @"right": @124, @"arrow_right": @124, @"arrowright": @124,
        @"down": @125, @"arrow_down": @125, @"arrowdown": @125,
        @"up": @126, @"arrow_up": @126, @"arrowup": @126,
        @"f1": @122, @"f2": @120, @"f3": @99, @"f4": @118, @"f5": @96, @"f6": @97, @"f7": @98,
        @"f8": @100, @"f9": @101, @"f10": @109, @"f11": @103, @"f12": @111, @"f13": @105, @"f14": @107, @"f15": @113, @"f16": @106,
        @"f17": @64, @"f18": @79, @"f19": @80, @"f20": @90, @"kp_0": @82, @"kp_1": @83, @"kp_2": @84, @"kp_3": @85, @"kp_4": @86,
        @"kp_5": @87, @"kp_6": @88, @"kp_7": @89, @"kp_8": @91, @"kp_9": @92, @"kp_enter": @76, @"kp_equal": @81,
        @"kp_multiply": @67, @"kp_add": @69, @"kp_subtract": @78, @"kp_decimal": @65, @"kp_divide": @75, @"clear": @71, @"help": @114,
        @"caps_lock": @57, @"capslock": @57, @"fn": @63, @"globe": @63};
}
static NSString *NormalizeModifierToken(NSString *name, BOOL *isRightOut) {
    NSString *norm = [name.lowercaseString stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    BOOL isRight = NO;
    if ([norm hasPrefix:@"right_"]) {
        norm = [norm substringFromIndex:6];
        isRight = YES;
    } else if ([norm hasPrefix:@"left_"]) {
        norm = [norm substringFromIndex:5];
    } else if ([norm hasSuffix:@"_l"] || [norm hasSuffix:@"_r"]) {
        isRight = [norm hasSuffix:@"_r"];
        norm = [norm substringToIndex:norm.length - 2];
    }
    if (isRightOut) *isRightOut = isRight;
    return norm;
}
static CGEventFlags Modifier(NSString *name) {
    NSString *norm = NormalizeModifierToken(name, NULL);
    if ([@[@"super", @"meta", @"cmd", @"command", @"win", @"windows", @"controlormeta", @"cmdorctrl", @"commandorcontrol"] containsObject:norm]) return kCGEventFlagMaskCommand;
    if ([@[@"ctrl", @"control"] containsObject:norm]) return kCGEventFlagMaskControl;
    if ([@[@"alt", @"option", @"opt"] containsObject:norm]) return kCGEventFlagMaskAlternate;
    if ([norm isEqualToString:@"shift"]) return kCGEventFlagMaskShift;
    if ([@[@"fn", @"globe"] containsObject:norm]) return kCGEventFlagMaskSecondaryFn;
    return 0;
}
static CGKeyCode ModifierCode(NSString *name) {
    BOOL right = NO;
    NormalizeModifierToken(name, &right);
    CGEventFlags modifier = Modifier(name);
    return modifier == kCGEventFlagMaskCommand ? (right ? 54 : 55)
        : modifier == kCGEventFlagMaskControl ? (right ? 62 : 59)
        : modifier == kCGEventFlagMaskAlternate ? (right ? 61 : 58)
        : modifier == kCGEventFlagMaskSecondaryFn ? 63
        : (right ? 60 : 56);
}
static CGKeyCode CharacterKey(NSString *character, CGEventFlags *flags) {
    __block CGKeyCode resolvedCode = 0;
    __block CGEventFlags resolvedFlags = flags ? *flags : 0;
    __block NSString *failureReason = nil;
    void (^lookup)(void) = ^{
        TISInputSourceRef source = TISCopyCurrentKeyboardLayoutInputSource();
        if (!source) {
            failureReason = @"The current keyboard layout is unavailable";
            return;
        }
        @try {
            CFDataRef data = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData);
            if (!data || CFDataGetLength(data) == 0) {
                failureReason = @"The current keyboard layout does not expose character mappings";
                return;
            }
            const UCKeyboardLayout *layout = (const UCKeyboardLayout *)CFDataGetBytePtr(data);
            const UInt32 variants[] = { 0, shiftKey, optionKey, shiftKey | optionKey };
            for (NSUInteger variant = 0; variant < 4; variant++) {
                for (UInt16 code = 0; code < 128; code++) {
                    UInt32 dead = 0;
                    UniChar output[8];
                    UniCharCount length = 0;
                    OSStatus status = UCKeyTranslate(layout, code, kUCKeyActionDown, variants[variant] >> 8, LMGetKbdType(), kUCKeyTranslateNoDeadKeysBit, &dead, 8, &length, output);
                    if (status == noErr && length == character.length && [[NSString stringWithCharacters:output length:length] isEqualToString:character]) {
                        if (variants[variant] & shiftKey) resolvedFlags |= kCGEventFlagMaskShift;
                        if (variants[variant] & optionKey) resolvedFlags |= kCGEventFlagMaskAlternate;
                        resolvedCode = code;
                        return;
                    }
                }
            }
            failureReason = [NSString stringWithFormat:@"The current keyboard layout cannot produce key %@", character];
        } @finally {
            CFRelease(source);
        }
    };
    if ([NSThread isMainThread]) {
        lookup();
    } else {
        dispatch_sync(dispatch_get_main_queue(), lookup);
    }
    if (failureReason) Fail(failureReason);
    if (flags) *flags = resolvedFlags;
    return resolvedCode;
}
static BOOL IsModifierKeyCode(CGKeyCode code) {
    return code == 54 || code == 55 || code == 56 || code == 58
        || code == 59 || code == 60 || code == 61 || code == 62 || code == 63;
}
static CGEventFlags HeldFlags(NSArray<NSNumber *> *held) {
    CGEventFlags flags = 0;
    for (NSNumber *item in held) switch (item.unsignedShortValue) {
        case 54: flags |= kCGEventFlagMaskCommand | NX_DEVICERCMDKEYMASK; break;
        case 55: flags |= kCGEventFlagMaskCommand | NX_DEVICELCMDKEYMASK; break;
        case 56: flags |= kCGEventFlagMaskShift | NX_DEVICELSHIFTKEYMASK; break;
        case 60: flags |= kCGEventFlagMaskShift | NX_DEVICERSHIFTKEYMASK; break;
        case 59: flags |= kCGEventFlagMaskControl | NX_DEVICELCTLKEYMASK; break;
        case 62: flags |= kCGEventFlagMaskControl | NX_DEVICERCTLKEYMASK; break;
        case 58: flags |= kCGEventFlagMaskAlternate | NX_DEVICELALTKEYMASK; break;
        case 61: flags |= kCGEventFlagMaskAlternate | NX_DEVICERALTKEYMASK; break;
        case 63: flags |= kCGEventFlagMaskSecondaryFn; break;
    }
    return flags;
}
static CGKeyCode ResolveSingleKeyCode(NSString *rawKey, CGEventFlags *flagsOut) {
    NSString *key = [rawKey.lowercaseString stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (!key.length) Fail(@"Missing keyboard key");
    CGEventFlags mod = Modifier(key);
    if (mod) {
        if (flagsOut) *flagsOut |= mod;
        return ModifierCode(key);
    }
    NSNumber *number = Keys()[key];
    if (number) return number.unsignedShortValue;
    if ([key isEqualToString:@"plus"] || (key.length == 1 && [key characterAtIndex:0] >= 33)) {
        return CharacterKey([key isEqualToString:@"plus"] ? @"+" : key, flagsOut);
    }
    Fail(@"Unsupported keyboard key on this platform");
    return 0;
}
static void HoldSyntheticKey(NSString *rawSpec) {
    CGEventFlags layoutFlags = 0;
    CGKeyCode code = ResolveSingleKeyCode(rawSpec, &layoutFlags);
    NSMutableOrderedSet<NSNumber *> *heldSet = SyntheticHeldKeysSet();
    if ([heldSet containsObject:@(code)]) {
        Fail(@"A requested key is already held; release it before holding again");
    }
    if (CGEventSourceKeyState(kCGEventSourceStateHIDSystemState, code)) {
        Fail(@"A requested key is already held; leave physical input untouched");
    }
    NSMutableArray<NSNumber *> *nextHeld = [heldSet.array mutableCopy];
    [nextHeld addObject:@(code)];
    CGEventRef down = CGEventCreateKeyboardEvent(EventSource(), code, true);
    if (!down) Fail(@"Could not create keyboard hold event");
    if (IsModifierKeyCode(code)) CGEventSetType(down, kCGEventFlagsChanged);
    CGEventSetFlags(down, HeldFlags(nextHeld) | layoutFlags);
    StampOwnEvent(down);
    ActionStarted = YES;
    CGEventPost(kCGHIDEventTap, down);
    CFRelease(down);
    PostedAt = NowMs();
    [heldSet addObject:@(code)];
}
static void ReleaseSyntheticKey(NSString *rawSpec) {
    CGEventFlags layoutFlags = 0;
    CGKeyCode code = ResolveSingleKeyCode(rawSpec, &layoutFlags);
    NSMutableOrderedSet<NSNumber *> *heldSet = SyntheticHeldKeysSet();
    if (![heldSet containsObject:@(code)]) return;
    [heldSet removeObject:@(code)];
    CGEventRef up = CGEventCreateKeyboardEvent(EventSource(), code, false);
    if (up) {
        if (IsModifierKeyCode(code)) CGEventSetType(up, kCGEventFlagsChanged);
        CGEventSetFlags(up, HeldFlags(heldSet.array));
        StampOwnEvent(up);
        ActionStarted = YES;
        CGEventPost(kCGHIDEventTap, up);
        CFRelease(up);
        PostedAt = NowMs();
    }
}
static void ReleaseSyntheticHeldInputs(void) {
    NSMutableSet<NSNumber *> *mouseSet = SyntheticHeldMouseSet();
    if (mouseSet.count > 0) {
        NSArray<NSNumber *> *buttons = [mouseSet allObjects];
        [mouseSet removeAllObjects];
        for (NSNumber *btnNum in buttons) {
            CGMouseButton btn = (CGMouseButton)btnNum.intValue;
            CGEventType upType = btn == kCGMouseButtonRight ? kCGEventRightMouseUp
                : btn == kCGMouseButtonCenter ? kCGEventOtherMouseUp : kCGEventLeftMouseUp;
            CGEventRef up = CGEventCreateMouseEvent(EventSource(), upType, SyntheticMouseLastPoint, btn);
            if (up) {
                CGEventSetFlags(up, HeldFlags(SyntheticHeldKeysSet().array));
                CGEventSetIntegerValueField(up, kCGMouseEventClickState, 1);
                StampOwnEvent(up);
                CGEventPost(kCGHIDEventTap, up);
                CFRelease(up);
                PostedAt = NowMs();
            }
        }
    }
    NSMutableOrderedSet<NSNumber *> *heldSet = SyntheticHeldKeysSet();
    while (heldSet.count > 0) {
        NSNumber *last = heldSet.lastObject;
        [heldSet removeObjectAtIndex:heldSet.count - 1];
        CGEventRef up = CGEventCreateKeyboardEvent(EventSource(), last.unsignedShortValue, false);
        if (up) {
            if (IsModifierKeyCode(last.unsignedShortValue)) CGEventSetType(up, kCGEventFlagsChanged);
            CGEventSetFlags(up, HeldFlags(heldSet.array));
            StampOwnEvent(up);
            CGEventPost(kCGHIDEventTap, up);
            CFRelease(up);
            PostedAt = NowMs();
        }
    }
}
static void HoldChord(NSRunningApplication *app, NSString *spec, BOOL pointerChord, void (^run)(CGEventFlags)) {
    NSArray *parts = [spec componentsSeparatedByString:@"+"]; NSString *key = [parts.lastObject lowercaseString];
    CGEventFlags flags = 0; NSMutableArray<NSNumber *> *codes = [NSMutableArray array];
    for (NSUInteger i = 0; i + 1 < parts.count; i++) {
        CGEventFlags modifier = Modifier(parts[i]); if (!modifier) Fail(@"Unsupported keyboard modifier"); flags |= modifier;
        NSNumber *code = @(ModifierCode(parts[i])); if (![codes containsObject:code]) [codes addObject:code];
    }
    CGEventFlags modifier = Modifier(key); CGKeyCode code;
    if (modifier) {
        code = ModifierCode(key);
        flags |= modifier;
    } else {
        NSNumber *number = Keys()[key];
        if (number) {
            code = number.unsignedShortValue;
        } else if ([key isEqualToString:@"plus"] || (key.length == 1 && [key characterAtIndex:0] >= 33)) {
            code = CharacterKey([key isEqualToString:@"plus"] ? @"+" : key, &flags);
        } else {
            Fail(@"Unsupported keyboard key on this platform");
            code = 0;
        }
    }
    if (parts.count == 1 && IsSyntheticKeyHeld(code)) {
        Fail(@"A requested key is already held; release it before pressing again");
    }
    // Layout-generated Shift/Option must be physically held for pointer chords.
    for (NSString *name in @[@"shift", @"alt"]) if (flags & Modifier(name)) {
        CGKeyCode left = ModifierCode(name), right = ModifierCode([name stringByAppendingString:@"_r"]);
        if (![codes containsObject:@(left)] && ![codes containsObject:@(right)] && code != left && code != right) [codes addObject:@(left)];
    }
    if (![codes containsObject:@(code)]) [codes addObject:@(code)];
    BOOL diagnostics = [NSProcessInfo.processInfo.environment[@"KLAUS_COMPUTER_USE_DIAGNOSTICS"] isEqualToString:@"1"];
    for (NSNumber *item in codes) {
        if (IsSyntheticKeyHeld(item.unsignedShortValue)) continue;
        BOOL physical = CGEventSourceKeyState(kCGEventSourceStateHIDSystemState, item.unsignedShortValue);
        if (diagnostics) fprintf(stderr, "key state before %s code=%u hid=%d combined=%d\n", spec.UTF8String, item.unsignedShortValue, physical, CGEventSourceKeyState(kCGEventSourceStateCombinedSessionState, item.unsignedShortValue));
        if (physical) Fail(@"A requested key is already held; leave physical input untouched");
    }
    NSMutableArray<NSNumber *> *activeCodes = [SyntheticHeldKeysSet().array mutableCopy];
    BOOL hasHeldModifiers = NO;
    for (NSNumber *heldItem in activeCodes) {
        if (IsModifierKeyCode(heldItem.unsignedShortValue)) {
            hasHeldModifiers = YES;
            break;
        }
    }
    if (app && !app.terminated) {
        NSRunningApplication *liveFront = NSWorkspace.sharedWorkspace.frontmostApplication;
        if (!liveFront || liveFront.processIdentifier != app.processIdentifier) {
            RestoreVerifiedAppFocus(app);
        }
        Foreground(app);
    }
    NSMutableArray<NSNumber *> *newlyPressed = [NSMutableArray array];
    @try {
        if (hasHeldModifiers) {
            for (NSNumber *heldItem in activeCodes) {
                CGKeyCode heldCode = heldItem.unsignedShortValue;
                if (!IsModifierKeyCode(heldCode)) continue;
                CGEventRef reassert = CGEventCreateKeyboardEvent(EventSource(), heldCode, true);
                if (reassert) {
                    CGEventSetType(reassert, kCGEventFlagsChanged);
                    CGEventSetFlags(reassert, HeldFlags(activeCodes));
                    PostEvent(reassert, app, pointerChord);
                }
            }
            Pause(0.025);
        }
        double mainKeyDownAtMs = 0;
        for (NSNumber *item in codes) {
            if ([activeCodes containsObject:item]) continue;
            CGKeyCode itemCode = item.unsignedShortValue;
            BOOL itemIsMod = IsModifierKeyCode(itemCode);
            CGEventRef down = CGEventCreateKeyboardEvent(EventSource(), itemCode, true);
            if (down && itemIsMod) CGEventSetType(down, kCGEventFlagsChanged);
            [activeCodes addObject:item];
            CGEventSetFlags(down, HeldFlags(activeCodes));
            PostEvent(down, app, pointerChord);
            [newlyPressed addObject:item];
            if (itemIsMod && itemCode != code) {
                Pause(0.025);
            } else if (!itemIsMod) {
                mainKeyDownAtMs = NowMs();
            }
        }
        CGEventFlags chordFlags = HeldFlags(activeCodes);
        run(chordFlags);
        if (chordFlags != 0 && !IsModifierKeyCode(code) && mainKeyDownAtMs > 0) {
            double remainingSec = 0.025 - ((NowMs() - mainKeyDownAtMs) / 1000.0);
            if (remainingSec > 0) Pause(remainingSec);
        }
    }
    @finally {
        for (NSNumber *item in newlyPressed.reverseObjectEnumerator) {
            CGKeyCode releaseCode = item.unsignedShortValue;
            [activeCodes removeObject:item];
            CGEventRef up = CGEventCreateKeyboardEvent(EventSource(), releaseCode, false);
            if (up) {
                if (IsModifierKeyCode(releaseCode)) CGEventSetType(up, kCGEventFlagsChanged);
                CGEventSetFlags(up, HeldFlags(activeCodes));
                CGEventSetIntegerValueField(up, kCGEventSourceUserData, 0x4b4c4155);
                if (pointerChord) CGEventPost(kCGHIDEventTap, up); else CGEventPostToPid(app.processIdentifier, up);
                CFRelease(up); PostedAt = NowMs();
            }
        }
        if (diagnostics) for (NSNumber *item in @[@56, @60]) fprintf(stderr, "key state after %s code=%u hid=%d combined=%d\n", spec.UTF8String, item.unsignedShortValue, CGEventSourceKeyState(kCGEventSourceStateHIDSystemState, item.unsignedShortValue), CGEventSourceKeyState(kCGEventSourceStateCombinedSessionState, item.unsignedShortValue));
    }
}
static void Keyboard(NSRunningApplication *app, NSString *spec, double duration) { HoldChord(app, spec, NO, ^(CGEventFlags flags) { (void)flags; Pause(duration); }); }
static void UnicodeWithOptions(NSRunningApplication *app, NSString *value, double delayMs, BOOL preventDoubleSpacePeriod, BOOL globalTap) {
    // Unicode events avoid altering the user's clipboard and preserve input focus.
    double clampedDelayMs = fmax(0.0, fmin(50.0, delayMs));
    if (preventDoubleSpacePeriod && LastUnicodeEndedWithSpace && value.length > 0 && [value characterAtIndex:0] == ' ') {
        // Separate back-to-back space calls so macOS automatic period substitution does not trigger.
        Pause(0.65);
    }
    for (NSUInteger offset = 0; offset < value.length;) {
        UniChar first = [value characterAtIndex:offset];
        if (first == '\r' || first == '\n') {
            if (globalTap) HoldChord(app, @"return", YES, ^(CGEventFlags flags) { (void)flags; });
            else Keyboard(app, @"return", 0);
            LastUnicodeEndedWithSpace = NO;
            offset++;
            if (first == '\r' && offset < value.length && [value characterAtIndex:offset] == '\n') offset++;
            continue;
        }
        if (preventDoubleSpacePeriod && LastUnicodeEndedWithSpace && first == ' ' && offset > 0) {
            // Separate consecutive space chunks cleanly past macOS's double-space auto-period window.
            Pause(0.65);
        }
        NSUInteger count = MIN((NSUInteger)20, value.length - offset);
        for (NSUInteger i = 0; i < count; i++) if ([value characterAtIndex:offset + i] == '\r' || [value characterAtIndex:offset + i] == '\n') { count = i; break; }
        if (count > 1 && offset + count < value.length && CFStringIsSurrogateHighCharacter([value characterAtIndex:offset + count - 1])) count--;
        if (preventDoubleSpacePeriod && count > 1 && offset + count < value.length) {
            // Keep consecutive spaces together by splitting before the trailing space run.
            // When the entire chunk consists of spaces (> 20 consecutive spaces), keep the full
            // chunk intact rather than degenerating to single-space events.
            if ([value characterAtIndex:offset + count - 1] == ' ' && [value characterAtIndex:offset + count] == ' ') {
                NSUInteger back = count;
                while (back > 0 && [value characterAtIndex:offset + back - 1] == ' ') {
                    back--;
                }
                if (back > 0) {
                    count = back;
                }
            }
        }
        UniChar chars[20]; [value getCharacters:chars range:NSMakeRange(offset, count)];
        CGEventRef down = CGEventCreateKeyboardEvent(EventSource(), 0, true); CGEventKeyboardSetUnicodeString(down, count, chars); PostEvent(down, app, globalTap);
        CGEventRef up = CGEventCreateKeyboardEvent(EventSource(), 0, false);
        if (up) {
            CGEventKeyboardSetUnicodeString(up, count, chars);
            StampOwnEvent(up);
            if (globalTap || !app) CGEventPost(kCGHIDEventTap, up);
            else CGEventPostToPid(app.processIdentifier, up);
            CFRelease(up);
            PostedAt = NowMs();
        }
        LastUnicodeEndedWithSpace = (count > 0 && chars[count - 1] == ' ');
        offset += count;
        if (clampedDelayMs > 0 && offset < value.length) {
            usleep((useconds_t)llround(clampedDelayMs * 1000.0));
        }
    }
}
static void Unicode(NSRunningApplication *app, NSString *value, NSDictionary *args, BOOL globalTap) {
    double delayMs = args[@"textEventDelayMs"] ? Numeric(args[@"textEventDelayMs"], 0, 50) : 0.25;
    BOOL preventDoubleSpace = args[@"preventDoubleSpacePeriod"] ? [args[@"preventDoubleSpacePeriod"] boolValue] : YES;
    UnicodeWithOptions(app, value, delayMs, preventDoubleSpace, globalTap);
}
static void Paste(NSRunningApplication *app, NSString *value, NSString *format) {
    NSPasteboard *board = NSPasteboard.generalPasteboard;
    // Snapshot the user's clipboard contents so the paste can put them back.
    NSMutableArray<NSDictionary<NSPasteboardType, NSData *> *> *saved = [NSMutableArray array];
    for (NSPasteboardItem *item in board.pasteboardItems) {
        NSMutableDictionary<NSPasteboardType, NSData *> *copy = [NSMutableDictionary dictionary];
        for (NSPasteboardType type in item.types) { NSData *data = [item dataForType:type]; if (data) copy[type] = data; }
        if (copy.count) [saved addObject:copy];
    }
    @try {
        NSPasteboardItem *item = [NSPasteboardItem new];
        [item setString:value forType:NSPasteboardTypeString];
        NSData *encoded = [value dataUsingEncoding:NSUTF8StringEncoding];
        if ([format isEqualToString:@"md"] && encoded) [item setData:encoded forType:@"net.daringfireball.markdown"];
        if ([format isEqualToString:@"html"] && encoded) [item setData:encoded forType:NSPasteboardTypeHTML];
        [board clearContents]; [board writeObjects:@[item]];
        Keyboard(app, @"super+v", 0);
        // Short bounded handoff before restoring the user's clipboard.
        Pause(0.012);
    } @finally {
        [board clearContents];
        NSMutableArray<NSPasteboardItem *> *restore = [NSMutableArray array];
        for (NSDictionary<NSPasteboardType, NSData *> *entry in saved) {
            NSPasteboardItem *item = [NSPasteboardItem new];
            for (NSPasteboardType type in entry) [item setData:entry[type] forType:type];
            [restore addObject:item];
        }
        if (restore.count) [board writeObjects:restore];
    }
}
static NSDictionary *Action(NSDictionary *args) {
    Permissions(NO); GuardSecureInputForDesktopInput(); BOOL unlocked = GuardInteraction(args); NSRunningApplication *running = VerifiedApplication(Dict(args[@"app"]));
    if (IsConfirmedActionGrace(args)) RestoreVerifiedAppFocus(running);
    Foreground(running);
    AXUIElementRef app = AXUIElementCreateApplication(running.processIdentifier);
    @try {
        CGWindowID expectedWindowId = (CGWindowID)Numeric(args[@"windowId"], 1, UINT32_MAX);
        id root; NSDictionary *window = Window(app, running.processIdentifier, &root, NO); CGRect rect = ReadRectangle(window[@"bounds"]);
        if (![window[@"windowId"] isEqual:args[@"windowId"]]) {
            NSDictionary *unavailable = InspectUnavailableAppWindows(app, running.processIdentifier, expectedWindowId);
            NSString *status = Text(unavailable[@"status"]);
            if ([status isEqualToString:@"otherSpace"] || [status isEqualToString:@"minimized"]) {
                Fail(UnavailableWindowErrorMessage(unavailable, running.localizedName ?: Text(Dict(args[@"app"])[@"name"])));
            }
            Fail(@"Approved window changed; read fresh app state before sending input");
        }
        if (!SameRectangle(rect, ReadRectangle(Dict(args[@"windowBounds"])))) Fail(@"Approved window changed; read fresh app state before sending input");
        NSString *name = Text(args[@"name"]);
        id selected = args[@"element"] ? ResolveElement(app, root, Dict(args[@"element"]), window[@"path"], [name isEqualToString:@"set_value"]) : nil;
        AXUIElementRef element = selected ? (__bridge AXUIElementRef)selected : NULL;
        if (([name isEqualToString:@"press_key"] || [name isEqualToString:@"type_text"] || [name isEqualToString:@"paste"]) && args[@"focusedElement"]) {
            id observed = ResolveElement(app, root, Dict(args[@"focusedElement"]), window[@"path"], NO);
            id focused = CopyAttribute(app, kAXFocusedUIElementAttribute);
            if (!IsElement(focused) || !CFEqual((__bridge CFTypeRef)observed, (__bridge CFTypeRef)focused)) Fail(@"Focused element changed; request fresh state before typing");
        }
        KlausPointerPacing pacing = PointerPacingForSpeed(args[@"pointerSpeed"]);
        if (ResidentPool && ResidentPool.active) {
            LastPreActionLumaGrid = [ResidentPool currentLumaGridWithTimestamp:NULL];
        } else {
            LastPreActionLumaGrid = nil;
        }
        if ([name isEqualToString:@"click"]) {
            NSString *button = Text(args[@"mouse_button"]); NSUInteger count = (NSUInteger)Numeric(args[@"click_count"], 1, 5);
            NSArray *actions = nil;
            if (element && count == 1 && [button isEqualToString:@"left"] && !args[@"key"] && !args[@"duration"]) {
                CFArrayRef names = NULL;
                if (AXUIElementCopyActionNames(element, &names) == kAXErrorSuccess) actions = CFBridgingRelease(names);
                else if (names) CFRelease(names);
            }
            if ([actions containsObject:(__bridge NSString *)kAXPressAction]) {
                Foreground(running); ActionStarted = YES; AXError error = AXUIElementPerformAction(element, kAXPressAction);
                if (error != kAXErrorActionUnsupported && error != kAXErrorNotImplemented) PostedAt = NowMs();
                if (error == kAXErrorSuccess) {
                    double settleCap = RunningSessionLoop ? fmin(pacing.settleDelay, 0.03) : pacing.settleDelay;
                    if (settleCap > 0) Pause(settleCap);
                    NSRunningApplication *front = NSWorkspace.sharedWorkspace.frontmostApplication;
                    BOOL focusChanged = front && front.processIdentifier != running.processIdentifier;
                    NSMutableDictionary *res = [@{@"applied": @YES} mutableCopy];
                    if (focusChanged) res[@"focusChanged"] = @YES;
                    return res;
                }
                if (error != kAXErrorActionUnsupported && error != kAXErrorNotImplemented) Fail(@"Accessibility press failed; action was not retried");
                ActionStarted = NO;
            }
            CGPoint point = element ? CGPointMake(CGRectGetMidX(ElementBounds(element)), CGRectGetMidY(ElementBounds(element))) : InputPoint(Dict(args[@"point"]), rect);
            if (!CGRectContainsPoint(rect, point)) Fail(@"Element click point is outside the approved window");
            VerifyPointerTarget(running, expectedWindowId, rect, point);
            double duration = args[@"duration"] ? Numeric(args[@"duration"], 0, 30) : 0.03;
            if (args[@"key"]) HoldChord(running, Text(args[@"key"]), YES, ^(CGEventFlags flags) { Mouse(running, expectedWindowId, rect, point, button, count, flags, duration, pacing); });
            else Mouse(running, expectedWindowId, rect, point, button, count, 0, duration, pacing);
        } else if ([name isEqualToString:@"perform_secondary_action"]) {
            if (!element) Fail(@"An accessibility element is required"); NSString *requested = Text(args[@"action"]);
            NSArray *actions = Describe(element, Text(args[@"element"][@"path"]), 0)[@"actions"];
            if (![actions filteredArrayUsingPredicate:[NSPredicate predicateWithFormat:@"raw == %@", requested]].count) Fail(@"Element does not expose this action");
            Foreground(running); ActionStarted = YES; AXError error = AXUIElementPerformAction(element, (__bridge CFStringRef)requested); PostedAt = NowMs();
            if (error != kAXErrorSuccess) Fail(@"Accessibility action failed; action was not retried");
        } else if ([name isEqualToString:@"set_value"]) {
            if (!element) Fail(@"An accessibility element is required"); Foreground(running); Set(element, kAXValueAttribute, (__bridge CFStringRef)Text(args[@"value"]));
        } else if ([name isEqualToString:@"select_text"]) {
            if (!element || [Attribute(element, kAXSubroleAttribute) isEqualToString:@"AXSecureTextField"]) Fail(@"This field does not expose selectable text");
            id rawValue = CopyAttribute(element, kAXValueAttribute);
            if (![rawValue isKindOfClass:NSString.class] || [rawValue length] > 50000) Fail(@"The full text field value is unavailable or exceeds the selection limit");
            // Selection offsets refer to raw UTF-16 text, never the display summary.
            NSString *value = rawValue, *needle = Text(args[@"text"]), *prefix = Text(args[@"prefix"]), *suffix = Text(args[@"suffix"]);
            if (!needle.length) Fail(@"Selection text is required"); NSString *match = [NSString stringWithFormat:@"%@%@%@", prefix, needle, suffix];
            NSRange found = [value rangeOfString:match]; if (found.location == NSNotFound) Fail(@"Selection text is no longer present");
            NSRange rest = NSMakeRange(found.location + 1, value.length - found.location - 1);
            if ([value rangeOfString:match options:0 range:rest].location != NSNotFound) Fail(@"Selection text is ambiguous; provide a prefix or suffix");
            CFRange range = CFRangeMake((CFIndex)(found.location + prefix.length), (CFIndex)needle.length); NSString *mode = Text(args[@"selection"]);
            if ([mode isEqualToString:@"cursor_before"]) range.length = 0; else if ([mode isEqualToString:@"cursor_after"]) { range.location += range.length; range.length = 0; }
            AXValueRef selectedRange = AXValueCreate(kAXValueCFRangeType, &range);
            @try { Foreground(running); Set(element, kAXSelectedTextRangeAttribute, selectedRange); } @finally { CFRelease(selectedRange); }
        } else if ([name isEqualToString:@"scroll"]) {
            CGPoint point;
            if (element) { CGRect frame = ElementBounds(element); point = CGPointMake(CGRectGetMidX(frame), CGRectGetMidY(frame)); }
            else point = InputPoint(Dict(args[@"point"]), rect);
            if (!CGRectContainsPoint(rect, point)) Fail(@"Scroll target is outside the approved window");
            KlausPointerPassthroughState ptState = KlausOverlayBeginPointerPassthrough(point.x, point.y);
            @try {
                VerifyPointerTarget(running, expectedWindowId, rect, point);
                double amount = Numeric(args[@"pages"], 0.1, 10) * 650; NSString *direction = Text(args[@"direction"]);
                int32_t dy = [direction isEqualToString:@"up"] ? (int32_t)amount : [direction isEqualToString:@"down"] ? -(int32_t)amount : 0;
                int32_t dx = [direction isEqualToString:@"left"] ? (int32_t)amount : [direction isEqualToString:@"right"] ? -(int32_t)amount : 0;
                Post(CGEventCreateMouseEvent(EventSource(), kCGEventMouseMoved, point, kCGMouseButtonLeft), running); Pause(0.02);
                CGEventRef event = CGEventCreateScrollWheelEvent(EventSource(), kCGScrollEventUnitPixel, 2, dy, dx); CGEventSetLocation(event, point);
                CGEventSetIntegerValueField(event, kCGScrollWheelEventIsContinuous, 1); Post(event, running);
            } @finally {
                KlausOverlayEndPointerPassthrough(ptState);
            }
        } else if ([name isEqualToString:@"drag"]) {
            CGPoint from = InputPoint(Dict(args[@"from"]), rect), to = InputPoint(Dict(args[@"to"]), rect);
            KlausPointerPassthroughState ptState = KlausOverlayBeginPointerPassthrough(from.x, from.y);
            @try {
                VerifyPointerTarget(running, expectedWindowId, rect, from);
                VerifyPointerTarget(running, expectedWindowId, rect, to);
                MovePointerSmooth(running, from, pacing);
                VerifyPointerTarget(running, expectedWindowId, rect, from);
                CGPoint current = from;
                Post(CGEventCreateMouseEvent(EventSource(), kCGEventLeftMouseDown, from, kCGMouseButtonLeft), running);
                @try {
                    for (NSUInteger i = 1; i <= pacing.dragSteps; i++) {
                        Check();
                        double fraction = (double)i / (double)pacing.dragSteps;
                        current = CGPointMake(from.x + (to.x - from.x) * fraction, from.y + (to.y - from.y) * fraction);
                        Post(CGEventCreateMouseEvent(EventSource(), kCGEventLeftMouseDragged, current, kCGMouseButtonLeft), running);
                        Pause(pacing.dragStepDelay);
                    }
                }
                @finally { CGEventRef up = CGEventCreateMouseEvent(EventSource(), kCGEventLeftMouseUp, current, kCGMouseButtonLeft); if (up) { CGEventSetIntegerValueField(up, kCGEventSourceUserData, 0x4b4c4155); CGEventPost(kCGHIDEventTap, up); CFRelease(up); PostedAt = NowMs(); } }
            } @finally {
                KlausOverlayEndPointerPassthrough(ptState);
            }
        } else if ([name isEqualToString:@"press_key"]) {
            GuardSecureInputForKeyboard();
            NSString *spec = Text(args[@"key"]);
            GuardSymbolicHotkeyInvocation(spec, args);
            BOOL isSymbolic = IsSymbolicHotkeySpec(spec);
            double duration = args[@"duration"] ? Numeric(args[@"duration"], 0, 30) : 0;
            HoldChord(running, spec, isSymbolic, ^(CGEventFlags flags) { (void)flags; Pause(duration); });
        }
        else if ([name isEqualToString:@"type_text"]) { GuardSecureInputForKeyboard(); Unicode(running, Text(args[@"text"]), args, NO); }
        else if ([name isEqualToString:@"paste"]) { GuardSecureInputForKeyboard(); Paste(running, Text(args[@"text"]), Text(args[@"format"])); }
        else Fail(@"Unknown native input operation");
        if (RunningSessionLoop && pacing.settleDelay <= 0.12) {
            // Minimum 30ms delivery buffer, then early-return as soon as the resident frame changes.
            Pause(0.03);
            if (ResidentPool && ResidentPool.active && LastPreActionLumaGrid.length == 32 * 18) {
                double capAt = CFAbsoluteTimeGetCurrent() + fmax(0.0, pacing.settleDelay - 0.03);
                while (CFAbsoluteTimeGetCurrent() < capAt) {
                    double frameTs = 0;
                    NSData *nowLuma = [ResidentPool currentLumaGridWithTimestamp:&frameTs];
                    if (frameTs > PostedAt && LumaGridDiffRatio(LastPreActionLumaGrid, nowLuma) >= 0.01) break;
                    Pause(0.015);
                }
            }
        } else {
            Pause(pacing.settleDelay);
        }
        NSRunningApplication *front = NSWorkspace.sharedWorkspace.frontmostApplication;
        BOOL focusChanged = front && front.processIdentifier != running.processIdentifier;
        NSMutableDictionary *res = [@{@"applied": @YES} mutableCopy];
        if (unlocked) res[@"autoUnlocked"] = @YES;
        if (focusChanged) res[@"focusChanged"] = @YES;
        return res;
    } @finally { CFRelease(app); }
}

static void PostGlobalMouseEvent(CGEventType type, CGPoint point, CGMouseButton button, int64_t clickState) {
    Check();
    CGEventRef ev = CGEventCreateMouseEvent(EventSource(), type, point, button);
    if (!ev) Fail(@"Could not create desktop mouse event");
    CGEventFlags synFlags = HeldFlags(SyntheticHeldKeysSet().array);
    if (synFlags) CGEventSetFlags(ev, CGEventGetFlags(ev) | synFlags);
    if (clickState > 0) CGEventSetIntegerValueField(ev, kCGMouseEventClickState, clickState);
    StampOwnEvent(ev);
    ActionStarted = YES;
    CGEventPost(kCGHIDEventTap, ev);
    CFRelease(ev);
    SyntheticMouseLastPoint = point;
    PostedAt = NowMs();
}

static void MoveGlobalPointerSmooth(CGPoint target, KlausPointerPacing pacing) {
    CGEventRef currentEvent = CGEventCreate(NULL);
    CGPoint start = currentEvent ? CGEventGetLocation(currentEvent) : target;
    if (currentEvent) CFRelease(currentEvent);
    BOOL isDragging = HasAnySyntheticMouseHeld();
    CGMouseButton moveBtn = isDragging ? PrimarySyntheticMouseButton() : kCGMouseButtonLeft;
    CGEventType moveType = !isDragging ? kCGEventMouseMoved
        : (moveBtn == kCGMouseButtonRight ? kCGEventRightMouseDragged
            : (moveBtn == kCGMouseButtonCenter ? kCGEventOtherMouseDragged : kCGEventLeftMouseDragged));
    double dist = hypot(target.x - start.x, target.y - start.y);
    if (dist < 4.0 || pacing.moveSteps <= 1) {
        PostGlobalMouseEvent(moveType, target, moveBtn, 0);
        return;
    }
    NSUInteger steps = pacing.moveSteps;
    for (NSUInteger i = 1; i <= steps; i++) {
        double t = (double)i / (double)steps;
        CGPoint pt = CGPointMake(start.x + (target.x - start.x) * t, start.y + (target.y - start.y) * t);
        PostGlobalMouseEvent(moveType, pt, moveBtn, 0);
        if (i < steps && pacing.moveStepDelay > 0) Pause(pacing.moveStepDelay);
    }
}

static NSDictionary *DesktopAction(NSDictionary *args) {
    Permissions(NO);
    NSString *name = Text(args[@"name"]);
    BOOL isRelease = [name isEqualToString:@"mouse_up"] || [name isEqualToString:@"key_up"]
        || [name isEqualToString:@"release_held"] || [name isEqualToString:@"release"];
    BOOL isMoveOnly = [name isEqualToString:@"mouse_move"];
    BOOL unlocked = isRelease ? NO : GuardInteraction(args);
    if (!isRelease) GuardSecureInputForDesktopInput();
    KlausPointerPacing pacing = PointerPacingForSpeed(args[@"pointerSpeed"]);
    NSRunningApplication *frontBefore = EffectiveForegroundApplication(NULL, NULL);
    if (!isRelease) {
        if (!isMoveOnly && [args[@"app"] isKindOfClass:NSDictionary.class]) {
            BOOL confirmedRestore = IsConfirmedActionGrace(args);
            BOOL companionRestore = frontBefore && frontBefore.processIdentifier == Parent && IsSteerFocusRestoreGrace(args);
            if (confirmedRestore || companionRestore) {
                NSDictionary *expected = (NSDictionary *)args[@"app"];
                if (expected[@"pid"]) {
                    pid_t expectedPid = (pid_t)Numeric(expected[@"pid"], 1, INT32_MAX);
                    if (!frontBefore || frontBefore.processIdentifier != expectedPid) {
                        NSRunningApplication *targetApp = [NSRunningApplication runningApplicationWithProcessIdentifier:expectedPid];
                        if (targetApp && !targetApp.terminated) {
                            RestoreVerifiedAppFocus(targetApp);
                            frontBefore = NSWorkspace.sharedWorkspace.frontmostApplication;
                        }
                    }
                }
            }
        }
        if (frontBefore) {
            NSString *fgTitle = FrontmostWindowTitleForApp(frontBefore);
            if (IsPrivacyProtectedBundleId(frontBefore.bundleIdentifier)
                || IsPrivateBrowsingTitleForBundle(fgTitle, frontBefore.bundleIdentifier)) {
                Fail([NSString stringWithFormat:@"Computer Use is blocked from operating protected window in '%@' for privacy and security reasons.", frontBefore.localizedName ?: frontBefore.bundleIdentifier]);
            }
        }
        if (!isMoveOnly) {
            GuardDesktopIdentity(args, frontBefore);
        }
    }
    CGRect virtualBounds = DesktopVirtualBounds();
    NSString *singlePointerBackend = [args[@"pointerBackend"] isKindOfClass:NSString.class] ? args[@"pointerBackend"] : @"cgEvent";
    BOOL singleTryIoHid = [singlePointerBackend isEqualToString:@"ioHIDPostEvent"] || [singlePointerBackend isEqualToString:@"auto"];

    if ([name isEqualToString:@"click"]) {
        GuardNoMouseHeld();
        CGPoint point = DesktopValidatedPoint(args, virtualBounds);
        KlausPointerPassthroughState ptState = KlausOverlayBeginPointerPassthrough(point.x, point.y);
        @try {
            NSUInteger count = args[@"click_count"] ? (NSUInteger)Numeric(args[@"click_count"], 1, 3) : 1;
            double duration = args[@"duration"] ? Numeric(args[@"duration"], 0, 30) : 0;
            NSString *buttonName = Text(args[@"mouse_button"]);
            if (singleTryIoHid && SyntheticHeldKeysSet().count == 0 && duration == 0 && (!buttonName.length || [buttonName isEqualToString:@"left"] || [buttonName isEqualToString:@"right"])
                && TryPostIoHidClick(point, buttonName.length ? buttonName : @"left", (NSInteger)count)) {
                PostedAt = NowMs();
                ActionStarted = YES;
                return @{@"ok": @YES, @"pointerBackend": @"ioHIDPostEvent"};
            }
            CGMouseButton btn = [buttonName isEqualToString:@"right"] ? kCGMouseButtonRight
                : [buttonName isEqualToString:@"middle"] ? kCGMouseButtonCenter : kCGMouseButtonLeft;
            CGEventType downType = btn == kCGMouseButtonRight ? kCGEventRightMouseDown
                : btn == kCGMouseButtonCenter ? kCGEventOtherMouseDown : kCGEventLeftMouseDown;
            CGEventType upType = btn == kCGMouseButtonRight ? kCGEventRightMouseUp
                : btn == kCGMouseButtonCenter ? kCGEventOtherMouseUp : kCGEventLeftMouseUp;
            MoveGlobalPointerSmooth(point, pacing);
            for (NSUInteger i = 1; i <= count; i++) {
                PostGlobalMouseEvent(downType, point, btn, (int64_t)i);
                @try {
                    if (duration > 0) Pause(duration);
                } @finally {
                    CGEventRef up = CGEventCreateMouseEvent(EventSource(), upType, point, btn);
                    if (up) {
                        CGEventFlags synFlags = HeldFlags(SyntheticHeldKeysSet().array);
                        if (synFlags) CGEventSetFlags(up, CGEventGetFlags(up) | synFlags);
                        CGEventSetIntegerValueField(up, kCGMouseEventClickState, (int64_t)i);
                        StampOwnEvent(up);
                        CGEventPost(kCGHIDEventTap, up);
                        CFRelease(up);
                        SyntheticMouseLastPoint = point;
                        PostedAt = NowMs();
                    }
                }
                if (i < count) Pause(0.012);
            }
        } @finally {
            KlausOverlayEndPointerPassthrough(ptState);
        }
    } else if ([name isEqualToString:@"move"]) {
        CGPoint point = DesktopValidatedPoint(args, virtualBounds);
        KlausPointerPassthroughState ptState = KlausOverlayBeginPointerPassthrough(point.x, point.y);
        @try {
            if (singleTryIoHid && !HasAnySyntheticMouseHeld() && SyntheticHeldKeysSet().count == 0
                && TryPostIoHidPointerEvent(kCGEventMouseMoved, point)) {
                SyntheticMouseLastPoint = point;
                PostedAt = NowMs();
                ActionStarted = YES;
                return @{@"ok": @YES, @"pointerBackend": @"ioHIDPostEvent"};
            }
            MoveGlobalPointerSmooth(point, pacing);
        } @finally {
            KlausOverlayEndPointerPassthrough(ptState);
        }
    } else if ([name isEqualToString:@"scroll"]) {
        CGPoint point = DesktopValidatedPoint(args, virtualBounds);
        KlausPointerPassthroughState ptState = KlausOverlayBeginPointerPassthrough(point.x, point.y);
        @try {
            int32_t dx = args[@"delta_x"] ? -(int32_t)llround(Numeric(args[@"delta_x"], -12000, 12000)) : 0;
            int32_t dy = args[@"delta_y"] ? -(int32_t)llround(Numeric(args[@"delta_y"], -12000, 12000)) : 0;
            if (!dx && !dy) Fail(@"Desktop scroll requires a non-zero delta_x or delta_y");
            if (singleTryIoHid && TryPostIoHidScroll(point, dy, dx)) {
                PostedAt = NowMs();
                ActionStarted = YES;
                return @{@"ok": @YES, @"pointerBackend": @"ioHIDPostEvent"};
            }
            PostGlobalMouseEvent(kCGEventMouseMoved, point, kCGMouseButtonLeft, 0);
            Pause(0.002);
            CGEventRef ev = CGEventCreateScrollWheelEvent(EventSource(), kCGScrollEventUnitPixel, 2, dy, dx);
            if (!ev) Fail(@"Could not create desktop scroll event");
            CGEventSetLocation(ev, point);
            CGEventSetIntegerValueField(ev, kCGScrollWheelEventIsContinuous, 1);
            StampOwnEvent(ev);
            ActionStarted = YES;
            CGEventPost(kCGHIDEventTap, ev);
            CFRelease(ev);
            PostedAt = NowMs();
        } @finally {
            KlausOverlayEndPointerPassthrough(ptState);
        }
    } else if ([name isEqualToString:@"drag"]) {
        GuardNoMouseHeld();
        NSArray *path = [args[@"path"] isKindOfClass:NSArray.class] ? args[@"path"] : @[];
        if (path.count < 2 || path.count > 16) Fail(@"Desktop drag path requires between 2 and 16 points");
        NSDictionary *first = Dict(path[0]);
        CGPoint start = DesktopValidatedPoint(first, virtualBounds);
        KlausPointerPassthroughState ptState = KlausOverlayBeginPointerPassthrough(start.x, start.y);
        @try {
            MoveGlobalPointerSmooth(start, pacing);
            CGPoint current = start;
            PostGlobalMouseEvent(kCGEventLeftMouseDown, start, kCGMouseButtonLeft, 1);
            @try {
                for (NSUInteger seg = 1; seg < path.count; seg++) {
                    NSDictionary *nextDict = Dict(path[seg]);
                    CGPoint target = DesktopValidatedPoint(nextDict, virtualBounds);
                    NSUInteger steps = MAX((NSUInteger)2, pacing.dragSteps / MAX((NSUInteger)1, path.count - 1));
                    CGPoint segStart = current;
                    for (NSUInteger s = 1; s <= steps; s++) {
                        double t = (double)s / (double)steps;
                        current = CGPointMake(segStart.x + (target.x - segStart.x) * t, segStart.y + (target.y - segStart.y) * t);
                        PostGlobalMouseEvent(kCGEventLeftMouseDragged, current, kCGMouseButtonLeft, 0);
                        Pause(pacing.dragStepDelay);
                    }
                }
            } @finally {
                CGEventRef up = CGEventCreateMouseEvent(EventSource(), kCGEventLeftMouseUp, current, kCGMouseButtonLeft);
                if (up) {
                    StampOwnEvent(up);
                    CGEventPost(kCGHIDEventTap, up);
                    CFRelease(up);
                    PostedAt = NowMs();
                }
            }
        } @finally {
            KlausOverlayEndPointerPassthrough(ptState);
        }
    } else if ([name isEqualToString:@"mouse_down"]) {
        GuardNoMouseHeld();
        CGPoint point = DesktopValidatedPoint(args, virtualBounds);
        NSString *buttonName = Text(args[@"mouse_button"]);
        CGMouseButton btn = [buttonName isEqualToString:@"right"] ? kCGMouseButtonRight
            : [buttonName isEqualToString:@"middle"] ? kCGMouseButtonCenter : kCGMouseButtonLeft;
        CGEventType downType = btn == kCGMouseButtonRight ? kCGEventRightMouseDown
            : btn == kCGMouseButtonCenter ? kCGEventOtherMouseDown : kCGEventLeftMouseDown;
        KlausPointerPassthroughState ptState = KlausOverlayBeginPointerPassthrough(point.x, point.y);
        @try {
            MoveGlobalPointerSmooth(point, pacing);
            PostGlobalMouseEvent(downType, point, btn, 1);
            [SyntheticHeldMouseSet() addObject:@(btn)];
        } @finally {
            KlausOverlayEndPointerPassthrough(ptState);
        }
    } else if ([name isEqualToString:@"mouse_move"]) {
        CGPoint point = DesktopValidatedPoint(args, virtualBounds);
        NSString *buttonName = Text(args[@"mouse_button"]);
        CGMouseButton btn = buttonName.length
            ? ([buttonName isEqualToString:@"right"] ? kCGMouseButtonRight
                : [buttonName isEqualToString:@"middle"] ? kCGMouseButtonCenter : kCGMouseButtonLeft)
            : PrimarySyntheticMouseButton();
        CGEventType dragType = btn == kCGMouseButtonRight ? kCGEventRightMouseDragged
            : btn == kCGMouseButtonCenter ? kCGEventOtherMouseDragged : kCGEventLeftMouseDragged;
        KlausPointerPassthroughState ptState = KlausOverlayBeginPointerPassthrough(point.x, point.y);
        @try {
            PostGlobalMouseEvent(dragType, point, btn, 0);
        } @finally {
            KlausOverlayEndPointerPassthrough(ptState);
        }
    } else if ([name isEqualToString:@"mouse_up"]) {
        CGPoint point = (args[@"x"] && args[@"y"]) ? DesktopValidatedPoint(args, virtualBounds) : SyntheticMouseLastPoint;
        NSString *buttonName = Text(args[@"mouse_button"]);
        CGMouseButton btn = buttonName.length
            ? ([buttonName isEqualToString:@"right"] ? kCGMouseButtonRight
                : [buttonName isEqualToString:@"middle"] ? kCGMouseButtonCenter : kCGMouseButtonLeft)
            : PrimarySyntheticMouseButton();
        CGEventType upType = btn == kCGMouseButtonRight ? kCGEventRightMouseUp
            : btn == kCGMouseButtonCenter ? kCGEventOtherMouseUp : kCGEventLeftMouseUp;
        KlausPointerPassthroughState ptState = KlausOverlayBeginPointerPassthrough(point.x, point.y);
        @try {
            [SyntheticHeldMouseSet() removeObject:@(btn)];
            PostGlobalMouseEvent(upType, point, btn, 1);
        } @finally {
            KlausOverlayEndPointerPassthrough(ptState);
        }
    } else if ([name isEqualToString:@"key_down"] || [name isEqualToString:@"hold"]) {
        GuardSecureInputForKeyboard();
        HoldSyntheticKey(Text(args[@"key"]));
    } else if ([name isEqualToString:@"key_up"]) {
        ReleaseSyntheticKey(Text(args[@"key"]));
    } else if ([name isEqualToString:@"release_held"] || [name isEqualToString:@"release"]) {
        ReleaseSyntheticHeldInputs();
    } else if ([name isEqualToString:@"press_key"]) {
        GuardSecureInputForKeyboard();
        NSString *spec = Text(args[@"key"]);
        GuardSymbolicHotkeyInvocation(spec, args);
        double duration = args[@"duration"] ? Numeric(args[@"duration"], 0, 30) : 0;
        HoldChord(frontBefore, spec, YES, ^(CGEventFlags flags) { (void)flags; Pause(duration); });
    } else if ([name isEqualToString:@"type_text"]) {
        GuardSecureInputForKeyboard();
        Unicode(frontBefore, Text(args[@"text"]), args, YES);
    } else if ([name isEqualToString:@"paste"]) {
        GuardSecureInputForKeyboard();
        if (!frontBefore) Fail(@"Desktop paste requires a foreground application");
        Paste(frontBefore, Text(args[@"text"]), Text(args[@"format"]));
    } else {
        Fail(@"Unknown desktop input operation");
    }

    Pause(pacing.settleDelay);
    NSRunningApplication *frontAfter = NSWorkspace.sharedWorkspace.frontmostApplication;
    BOOL focusChanged = frontBefore && frontAfter && frontBefore.processIdentifier != frontAfter.processIdentifier;
    NSMutableDictionary *res = [@{@"applied": @YES} mutableCopy];
    if (unlocked) res[@"autoUnlocked"] = @YES;
    if (focusChanged) res[@"focusChanged"] = @YES;
    if (frontAfter && frontAfter.processIdentifier > 0 && frontAfter.localizedName.length) {
        res[@"app"] = Identity(frontAfter, frontAfter.localizedName);
    }
    return res;
}

// --- 34 macOS Symbolic HotKeys (D6-08) ---
typedef OSStatus (*CGSGetSymbolicHotKeyValueFn)(int hotKey, unichar *keyEquivalent, uint16_t *virtualKeyCode, uint32_t *modifiers);

static NSDictionary *SymbolicHotKeyTable(void) {
    static NSDictionary *table = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        table = @{
            @"spotlight":                      @{@"id": @64,  @"fallback": @"super+space"},
            @"spotlight_window":               @{@"id": @65,  @"fallback": @"super+alt+space"},
            @"finder_search":                  @{@"id": @65,  @"fallback": @"super+alt+space"},
            @"look_up_word":                   @{@"id": @70,  @"fallback": @"super+ctrl+d"},
            @"mission_control":                @{@"id": @32,  @"fallback": @"ctrl+up"},
            @"application_windows":            @{@"id": @33,  @"fallback": @"ctrl+down"},
            @"app_expose":                     @{@"id": @33,  @"fallback": @"ctrl+down"},
            @"show_desktop":                   @{@"id": @36,  @"fallback": @"f11"},
            @"space_left":                     @{@"id": @79,  @"fallback": @"ctrl+left"},
            @"move_left_space":                @{@"id": @79,  @"fallback": @"ctrl+left"},
            @"space_right":                    @{@"id": @81,  @"fallback": @"ctrl+right"},
            @"move_right_space":               @{@"id": @81,  @"fallback": @"ctrl+right"},
            @"switch_desktop_1":               @{@"id": @118, @"fallback": @"ctrl+1"},
            @"switch_desktop_2":               @{@"id": @119, @"fallback": @"ctrl+2"},
            @"switch_desktop_3":               @{@"id": @120, @"fallback": @"ctrl+3"},
            @"switch_desktop_4":               @{@"id": @121, @"fallback": @"ctrl+4"},
            @"switch_desktop_5":               @{@"id": @122, @"fallback": @"ctrl+5"},
            @"switch_desktop_6":               @{@"id": @123, @"fallback": @"ctrl+6"},
            @"switch_desktop_7":               @{@"id": @124, @"fallback": @"ctrl+7"},
            @"switch_desktop_8":               @{@"id": @125, @"fallback": @"ctrl+8"},
            @"switch_desktop_9":               @{@"id": @126, @"fallback": @"ctrl+9"},
            @"screenshot":                     @{@"id": @28,  @"fallback": @"super+shift+3"},
            @"screenshot_full":                @{@"id": @28,  @"fallback": @"super+shift+3"},
            @"screenshot_to_clipboard":        @{@"id": @29,  @"fallback": @"super+ctrl+shift+3"},
            @"screenshot_clipboard":           @{@"id": @29,  @"fallback": @"super+ctrl+shift+3"},
            @"screenshot_region":              @{@"id": @30,  @"fallback": @"super+shift+4"},
            @"screenshot_selection":           @{@"id": @30,  @"fallback": @"super+shift+4"},
            @"screenshot_region_to_clipboard": @{@"id": @31,  @"fallback": @"super+ctrl+shift+4"},
            @"screenshot_panel":               @{@"id": @184, @"fallback": @"super+shift+5"},
            @"toggle_dock_autohide":           @{@"id": @52,  @"fallback": @"super+alt+d"},
            @"dock_toggle":                    @{@"id": @52,  @"fallback": @"super+alt+d"},
            @"previous_input_source":          @{@"id": @60,  @"fallback": @"ctrl+space"},
            @"input_source_prev":              @{@"id": @60,  @"fallback": @"ctrl+space"},
            @"next_input_source":              @{@"id": @61,  @"fallback": @"ctrl+alt+space"},
            @"input_source_next":              @{@"id": @61,  @"fallback": @"ctrl+alt+space"},
            @"launchpad":                      @{@"id": @160, @"fallback": @"f4"},
            @"notification_center":            @{@"id": @163, @"fallback": @"fn+n"},
            @"control_center":                 @{@"id": @190, @"fallback": @"fn+c"},
            @"dictation":                      @{@"id": @164, @"fallback": @"f5"},
            @"siri":                           @{@"id": @176, @"fallback": @"f5"},
            @"lock_screen":                    @{@"id": @179, @"fallback": @"super+ctrl+q"},
            @"quick_note":                     @{@"id": @222, @"fallback": @"fn+q"},
            @"character_viewer":               @{@"id": @186, @"fallback": @"super+ctrl+space"},
            @"emoji_picker":                   @{@"id": @186, @"fallback": @"super+ctrl+space"},
            @"focus_menu_bar":                 @{@"id": @7,   @"fallback": @"ctrl+f2"},
            @"focus_dock":                     @{@"id": @8,   @"fallback": @"ctrl+f3"},
            @"focus_floating_window":          @{@"id": @9,   @"fallback": @"ctrl+f6"},
            @"focus_toolbar":                  @{@"id": @10,  @"fallback": @"ctrl+f5"},
            @"focus_next_control":             @{@"id": @13,  @"fallback": @"ctrl+f7"},
            @"toggle_full_keyboard_access":    @{@"id": @12,  @"fallback": @"ctrl+f1"},
            @"focus_next_window":              @{@"id": @27,  @"fallback": @"super+`"},
            @"focus_application_window":       @{@"id": @51,  @"fallback": @"ctrl+f4"},
            @"focus_status_items":             @{@"id": @57,  @"fallback": @"ctrl+f8"},
            @"focus_status_menus":             @{@"id": @57,  @"fallback": @"ctrl+f8"},
            @"toggle_zoom":                    @{@"id": @15,  @"fallback": @"super+alt+8"},
            @"zoom_toggle":                    @{@"id": @15,  @"fallback": @"super+alt+8"},
            @"zoom_in":                        @{@"id": @17,  @"fallback": @"super+alt+="},
            @"zoom_out":                       @{@"id": @19,  @"fallback": @"super+alt+-"},
            @"invert_screen":                  @{@"id": @21,  @"fallback": @"super+alt+ctrl+8"},
            @"invert_colors":                  @{@"id": @21,  @"fallback": @"super+alt+ctrl+8"},
            @"toggle_zoom_smoothing":          @{@"id": @23,  @"fallback": @"super+alt+\\"},
            @"increase_contrast":              @{@"id": @25,  @"fallback": @"super+alt+ctrl+."},
            @"decrease_contrast":              @{@"id": @26,  @"fallback": @"super+alt+ctrl+,"},
            @"toggle_voice_over":              @{@"id": @59,  @"fallback": @"super+f5"},
            @"voiceover_toggle":               @{@"id": @59,  @"fallback": @"super+f5"},
            @"help":                           @{@"id": @98,  @"fallback": @"super+shift+/"},
            @"help_menu":                      @{@"id": @98,  @"fallback": @"super+shift+/"},
            @"minimize_window":                @{@"id": @23,  @"fallback": @"super+m"},
            @"hide_app":                       @{@"id": @24,  @"fallback": @"super+h"},
        };
    });
    return table;
}

static NSDictionary *TriggerSymbolicHotKey(NSDictionary *args) {
    Permissions(NO);
    NSString *name = [Text(args[@"name"]) lowercaseString];
    NSDictionary *entry = SymbolicHotKeyTable()[name];
    if (!entry) Fail([NSString stringWithFormat:@"Unknown macOS symbolic hotkey: %@", name]);
    int hotKeyId = [entry[@"id"] intValue];
    NSString *fallbackChord = entry[@"fallback"];
    GuardSymbolicHotkeyInvocation(fallbackChord ?: name, @{@"allowSymbolicHotkeys": @YES});

    static CGSGetSymbolicHotKeyValueFn getSymFn = NULL;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        void *handle = dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", RTLD_LAZY);
        if (handle) getSymFn = (CGSGetSymbolicHotKeyValueFn)dlsym(handle, "CGSGetSymbolicHotKeyValue");
    });

    BOOL usedCgs = NO;
    if (getSymFn) {
        unichar keyEq = 0;
        uint16_t vk = 0;
        uint32_t mods = 0;
        if (getSymFn(hotKeyId, &keyEq, &vk, &mods) == noErr && vk != 0xFFFF && vk < 128) {
            CGEventFlags flags = (CGEventFlags)mods;
            NSMutableArray<NSNumber *> *modCodes = [NSMutableArray array];
            if (flags & kCGEventFlagMaskCommand) [modCodes addObject:@55];
            if (flags & kCGEventFlagMaskControl) [modCodes addObject:@59];
            if (flags & kCGEventFlagMaskAlternate) [modCodes addObject:@58];
            if (flags & kCGEventFlagMaskShift) [modCodes addObject:@56];
            NSMutableArray<NSNumber *> *active = [NSMutableArray array];
            for (NSNumber *mc in modCodes) {
                [active addObject:mc];
                CGEventRef md = CGEventCreateKeyboardEvent(EventSource(), mc.unsignedShortValue, true);
                if (md) {
                    CGEventSetFlags(md, HeldFlags(active));
                    StampOwnEvent(md);
                    CGEventPost(kCGHIDEventTap, md);
                    CFRelease(md);
                }
            }
            CGEventRef down = CGEventCreateKeyboardEvent(EventSource(), (CGKeyCode)vk, true);
            CGEventRef up = CGEventCreateKeyboardEvent(EventSource(), (CGKeyCode)vk, false);
            if (down && up) {
                CGEventSetFlags(down, flags | HeldFlags(active));
                CGEventSetFlags(up, flags | HeldFlags(active));
                StampOwnEvent(down); StampOwnEvent(up);
                ActionStarted = YES;
                CGEventPost(kCGHIDEventTap, down);
                Pause(0.025);
                CGEventPost(kCGHIDEventTap, up);
                PostedAt = NowMs();
                CFRelease(down); CFRelease(up);
                usedCgs = YES;
            } else {
                if (down) CFRelease(down);
                if (up) CFRelease(up);
            }
            for (NSNumber *mc in modCodes.reverseObjectEnumerator) {
                [active removeObject:mc];
                CGEventRef mu = CGEventCreateKeyboardEvent(EventSource(), mc.unsignedShortValue, false);
                if (mu) {
                    CGEventSetFlags(mu, HeldFlags(active));
                    StampOwnEvent(mu);
                    CGEventPost(kCGHIDEventTap, mu);
                    CFRelease(mu);
                }
            }
            if (usedCgs) {
                PostedAt = NowMs();
            }
        }
    }
    if (!usedCgs) {
        NSRunningApplication *front = NSWorkspace.sharedWorkspace.frontmostApplication;
        HoldChord(front, fallbackChord, YES, ^(CGEventFlags flags) { (void)flags; Pause(0.025); });
    }
    return @{@"triggered": @YES, @"name": name, @"symbolicId": @(hotKeyId), @"resolvedLiveBinding": @(usedCgs)};
}

typedef bool (*CGSIsSymbolicHotKeyEnabledFn)(int hotKeyId);
typedef CGError (*CGSSetSymbolicHotKeyEnabledFn)(int hotKeyId, bool enabled);
static NSMutableDictionary<NSNumber *, NSNumber *> *BorrowedSymbolicHotKeys = nil;

static void ResolveSymbolicHotKeyToggleFns(CGSIsSymbolicHotKeyEnabledFn *isEnabledOut, CGSSetSymbolicHotKeyEnabledFn *setEnabledOut) {
    static CGSIsSymbolicHotKeyEnabledFn isFn = NULL;
    static CGSSetSymbolicHotKeyEnabledFn setFn = NULL;
    static dispatch_once_t once;
    dispatch_once(&once, ^{
        void *handle = dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", RTLD_LAZY);
        if (handle) {
            isFn = (CGSIsSymbolicHotKeyEnabledFn)dlsym(handle, "CGSIsSymbolicHotKeyEnabled");
            setFn = (CGSSetSymbolicHotKeyEnabledFn)dlsym(handle, "CGSSetSymbolicHotKeyEnabled");
        }
    });
    if (isEnabledOut) *isEnabledOut = isFn;
    if (setEnabledOut) *setEnabledOut = setFn;
}

static NSDictionary *BorrowSymbolicHotKeyRpc(NSDictionary *args) {
    id rawId = args[@"symbolicId"] ?: args[@"hotKeyId"];
    int hotKeyId = (int)Numeric(rawId, 1, 256);
    CGSIsSymbolicHotKeyEnabledFn isFn = NULL;
    CGSSetSymbolicHotKeyEnabledFn setFn = NULL;
    ResolveSymbolicHotKeyToggleFns(&isFn, &setFn);
    if (!isFn || !setFn) {
        return @{@"ok": @NO, @"symbolicId": @(hotKeyId), @"backend": @"unavailable"};
    }
    BOOL wasEnabled = isFn(hotKeyId) ? YES : NO;
    CGError err = setFn(hotKeyId, false);
    if (err != kCGErrorSuccess) {
        return @{@"ok": @NO, @"symbolicId": @(hotKeyId), @"wasEnabled": wasEnabled ? @YES : @NO, @"cgError": @(err), @"backend": @"cgs"};
    }
    BOOL isNowEnabled = isFn(hotKeyId) ? YES : NO;
    if (!BorrowedSymbolicHotKeys) BorrowedSymbolicHotKeys = [NSMutableDictionary dictionary];
    if (!BorrowedSymbolicHotKeys[@(hotKeyId)]) {
        BorrowedSymbolicHotKeys[@(hotKeyId)] = wasEnabled ? @YES : @NO;
    }
    return @{@"ok": @YES, @"symbolicId": @(hotKeyId), @"wasEnabled": wasEnabled ? @YES : @NO, @"isNowEnabled": isNowEnabled ? @YES : @NO, @"backend": @"cgs"};
}

static NSDictionary *RestoreSymbolicHotKeyRpc(NSDictionary *args) {
    id rawId = args[@"symbolicId"] ?: args[@"hotKeyId"];
    int hotKeyId = (int)Numeric(rawId, 1, 256);
    CGSIsSymbolicHotKeyEnabledFn isFn = NULL;
    CGSSetSymbolicHotKeyEnabledFn setFn = NULL;
    ResolveSymbolicHotKeyToggleFns(&isFn, &setFn);
    if (!setFn) {
        return @{@"ok": @NO, @"symbolicId": @(hotKeyId), @"backend": @"unavailable"};
    }
    BOOL restoreEnabled = YES;
    if ([args[@"enabled"] isKindOfClass:NSNumber.class]) {
        restoreEnabled = [args[@"enabled"] boolValue];
    } else if (BorrowedSymbolicHotKeys[@(hotKeyId)]) {
        restoreEnabled = [BorrowedSymbolicHotKeys[@(hotKeyId)] boolValue];
    }
    CGError err = setFn(hotKeyId, restoreEnabled ? true : false);
    BOOL isNowEnabled = isFn ? (isFn(hotKeyId) ? YES : NO) : restoreEnabled;
    [BorrowedSymbolicHotKeys removeObjectForKey:@(hotKeyId)];
    return @{@"ok": (err == kCGErrorSuccess) ? @YES : @NO, @"symbolicId": @(hotKeyId), @"enabled": restoreEnabled ? @YES : @NO, @"isNowEnabled": isNowEnabled ? @YES : @NO, @"backend": @"cgs"};
}

static void RestoreAllBorrowedSymbolicHotKeys(void) {
    if (!BorrowedSymbolicHotKeys.count) return;
    CGSSetSymbolicHotKeyEnabledFn setFn = NULL;
    ResolveSymbolicHotKeyToggleFns(NULL, &setFn);
    if (setFn) {
        for (NSNumber *key in [BorrowedSymbolicHotKeys allKeys]) {
            setFn([key intValue], [BorrowedSymbolicHotKeys[key] boolValue] ? true : false);
        }
    }
    [BorrowedSymbolicHotKeys removeAllObjects];
}

static void ReleaseCommonModifiersGlobal(void) {
    ReleaseSyntheticHeldInputs();
    const CGKeyCode mods[6] = { 55, 54, 56, 60, 58, 59 };
    for (int i = 0; i < 6; i++) {
        CGEventRef up = CGEventCreateKeyboardEvent(EventSource(), mods[i], false);
        if (up) {
            StampOwnEvent(up);
            CGEventPost(kCGHIDEventTap, up);
            CFRelease(up);
        }
    }
}

static CGDirectDisplayID DisplayIdForPoint(CGPoint pt) {
    CGDirectDisplayID dispId = kCGNullDirectDisplay;
    uint32_t count = 0;
    if (CGGetDisplaysWithPoint(pt, 1, &dispId, &count) == kCGErrorSuccess && count > 0) return dispId;
    return CGMainDisplayID();
}

// --- In-process contiguous BatchExecute (D5-03 / D6-02 / D6-03 / D6-04) ---
static NSDictionary *BatchExecute(NSDictionary *args) {
    Permissions(NO);
    NSArray *steps = [args[@"steps"] isKindOfClass:NSArray.class] ? args[@"steps"] : nil;
    if (!steps || !steps.count) Fail(@"BatchExecute requires a non-empty steps array");
    if (steps.count > 48) Fail(@"BatchExecute exceeds the 48-step limit");

    NSString *pointerBackend = [args[@"pointerBackend"] isKindOfClass:NSString.class] ? args[@"pointerBackend"] : @"cgEvent";
    BOOL isolateCursor = [args[@"isolateCursor"] isKindOfClass:NSNumber.class] && [args[@"isolateCursor"] boolValue];
    BOOL guardDisplaySwitch = !([args[@"guardDisplaySwitch"] isKindOfClass:NSNumber.class] && ![args[@"guardDisplaySwitch"] boolValue]);
    double clickPacingSec = [args[@"clickPacingMs"] isKindOfClass:NSNumber.class]
        ? fmax(0.0, fmin(0.5, [args[@"clickPacingMs"] doubleValue] / 1000.0))
        : 0.004;
    NSString *speed = [args[@"pointerSpeed"] isKindOfClass:NSString.class] ? args[@"pointerSpeed"] : @"fast";
    NSMutableDictionary *(^makeStepDesktopArgs)(NSDictionary *) = ^NSMutableDictionary *(NSDictionary *stepDict) {
        NSMutableDictionary *dArgs = [stepDict mutableCopy];
        dArgs[@"pointerSpeed"] = speed;
        for (NSString *inheritKey in @[
            @"app",
            @"allowSymbolicHotkeys",
            @"lastOwnInputAt",
            @"cooldownUntil",
            @"autoUnlock",
            @"confirmedByUser",
            @"confirmedAtMs",
            @"restoreTargetFocus",
            @"steeredAtMs",
        ]) {
            if (args[inheritKey] && !dArgs[inheritKey]) {
                dArgs[inheritKey] = args[inheritKey];
            }
        }
        return dArgs;
    };

    // Guard NSAutomaticPeriodSubstitutionEnabled while typing in a batch.
    CFPropertyListRef savedPeriodSub = CFPreferencesCopyAppValue(CFSTR("NSAutomaticPeriodSubstitutionEnabled"), kCFPreferencesAnyApplication);
    BOOL disabledPeriodSub = NO;
    CGDirectDisplayID initialDisplayId = LastObservedPointerDisplayId;
    if (initialDisplayId == 0) {
        CGEventRef probe = CGEventCreate(NULL);
        if (probe) {
            initialDisplayId = DisplayIdForPoint(CGEventGetLocation(probe));
            CFRelease(probe);
        }
    }
    NSMutableArray<NSDictionary *> *executed = [NSMutableArray arrayWithCapacity:steps.count];
    BOOL displayChangedAborted = NO;
    BOOL usedIoHidBackend = NO;
    BOOL useHidBackend = [pointerBackend isEqualToString:@"ioHIDPostEvent"] || [pointerBackend isEqualToString:@"auto"];
    double hidAccel = useHidBackend ? QueryHidPointerAcceleration() : -1.0;
    if (hidAccel > 0.0) {
        double accelFactor = fmax(0.75, fmin(1.25, 1.0 / fmax(0.5, hidAccel)));
        clickPacingSec *= accelFactor;
    }
    GuardSecureInputForDesktopInput();
    BOOL observeAfter = [args[@"observeAfter"] isKindOfClass:NSNumber.class] ? [args[@"observeAfter"] boolValue] : NO;
    CGDirectDisplayID targetObserveDisplay = initialDisplayId ? initialDisplayId : CGMainDisplayID();
    NSInteger callerCaptureFps = [args[@"captureFps"] isKindOfClass:NSNumber.class]
        ? (NSInteger)Numeric(args[@"captureFps"], 1, 120)
        : 60;
    uint64_t preActionFrameSeq = DisplayPool ? [DisplayPool latestSequenceForDisplayId:targetObserveDisplay] : 0;

    @try {
        if (isolateCursor) SetSystemCursorIsolated(YES);
        @try {
        for (NSUInteger i = 0; i < steps.count; i++) {
            Check();
            GuardSecureInputForDesktopInput();
            NSDictionary *step = Dict(steps[i]);
            NSString *kind = [Text(step[@"kind"] ?: step[@"name"] ?: step[@"action"]) lowercaseString];
            if (!kind.length) Fail(@"Batch step missing kind");

            if (guardDisplaySwitch && initialDisplayId != 0 && step[@"x"] && step[@"y"]) {
                CGPoint targetPt = CGPointMake([step[@"x"] doubleValue], [step[@"y"] doubleValue]);
                CGDirectDisplayID targetDisp = DisplayIdForPoint(targetPt);
                if (targetDisp != initialDisplayId) {
                    ReleaseCommonModifiersGlobal();
                    LastObservedPointerDisplayId = targetDisp;
                    displayChangedAborted = YES;
                    [executed addObject:@{@"index": @(i), @"kind": kind, @"aborted": @YES, @"reason": @"The pointer changed displays. Wait for a fresh picture."}];
                    break;
                }
            }

            if ([kind isEqualToString:@"wait"]) {
                id rawWait = step[@"durationMs"] ?: step[@"duration_ms"] ?: step[@"ms"];
                double ms = rawWait ? Numeric(rawWait, 0, 5000) : 120.0;
                Pause(ms / 1000.0);
                [executed addObject:@{@"index": @(i), @"kind": kind, @"ok": @YES}];
            } else if ([kind isEqualToString:@"release_modifiers"] || [kind isEqualToString:@"release_held"] || [kind isEqualToString:@"release"]) {
                if ([kind isEqualToString:@"release_modifiers"]) ReleaseCommonModifiersGlobal();
                else ReleaseSyntheticHeldInputs();
                [executed addObject:@{@"index": @(i), @"kind": kind, @"ok": @YES}];
            } else if ([kind isEqualToString:@"symbolic_hotkey"]) {
                NSDictionary *hk = TriggerSymbolicHotKey(@{@"name": Text(step[@"hotkey"] ?: step[@"key"])});
                [executed addObject:@{@"index": @(i), @"kind": kind, @"ok": @YES, @"result": hk}];
            } else if ([kind isEqualToString:@"move"] || [kind isEqualToString:@"mouse_move"] || [kind isEqualToString:@"desktop_move"]) {
                BOOL tryHid = ([pointerBackend isEqualToString:@"ioHIDPostEvent"] || [pointerBackend isEqualToString:@"auto"])
                    && ![kind isEqualToString:@"mouse_move"]
                    && !HasAnySyntheticMouseHeld() && SyntheticHeldKeysSet().count == 0;
                if (tryHid && step[@"x"] && step[@"y"]
                    && TryPostIoHidPointerEvent(kCGEventMouseMoved, CGPointMake([step[@"x"] doubleValue], [step[@"y"] doubleValue]))) {
                    SyntheticMouseLastPoint = CGPointMake([step[@"x"] doubleValue], [step[@"y"] doubleValue]);
                    usedIoHidBackend = YES;
                    PostedAt = NowMs(); ActionStarted = YES;
                } else {
                    NSMutableDictionary *dArgs = makeStepDesktopArgs(step);
                    dArgs[@"name"] = [kind isEqualToString:@"mouse_move"] ? @"mouse_move" : @"move";
                    DesktopAction(dArgs);
                }
                [executed addObject:@{@"index": @(i), @"kind": kind, @"ok": @YES}];
            } else if (([kind isEqualToString:@"click"] || [kind isEqualToString:@"desktop_click"] || [kind isEqualToString:@"double_click"] || [kind isEqualToString:@"right_click"])
                       && ([pointerBackend isEqualToString:@"ioHIDPostEvent"] || [pointerBackend isEqualToString:@"auto"])
                       && SyntheticHeldKeysSet().count == 0
                       && step[@"x"] && step[@"y"] && !step[@"key"] && !step[@"duration"]) {
                NSString *btn = [kind isEqualToString:@"right_click"] ? @"right" : (Text(step[@"mouse_button"]).length ? Text(step[@"mouse_button"]) : @"left");
                NSInteger cc = [kind isEqualToString:@"double_click"] ? 2 : (step[@"click_count"] ? [step[@"click_count"] integerValue] : 1);
                CGPoint pt = CGPointMake([step[@"x"] doubleValue], [step[@"y"] doubleValue]);
                if (([btn isEqualToString:@"left"] || [btn isEqualToString:@"right"]) && TryPostIoHidClick(pt, btn, cc)) {
                    usedIoHidBackend = YES;
                    PostedAt = NowMs(); ActionStarted = YES;
                } else {
                    NSMutableDictionary *dArgs = makeStepDesktopArgs(step);
                    dArgs[@"name"] = @"click";
                    dArgs[@"mouse_button"] = btn;
                    dArgs[@"click_count"] = @(cc);
                    DesktopAction(dArgs);
                }
                [executed addObject:@{@"index": @(i), @"kind": kind, @"ok": @YES}];
            } else if (([kind isEqualToString:@"scroll"] || [kind isEqualToString:@"desktop_scroll"])
                       && ([pointerBackend isEqualToString:@"ioHIDPostEvent"] || [pointerBackend isEqualToString:@"iohid"] || [pointerBackend isEqualToString:@"auto"])
                       && step[@"x"] && step[@"y"]) {
                CGPoint pt = CGPointMake([step[@"x"] doubleValue], [step[@"y"] doubleValue]);
                int32_t dy = step[@"scroll_y"] ? [step[@"scroll_y"] intValue] : (step[@"delta_y"] ? [step[@"delta_y"] intValue] : -3);
                int32_t dx = step[@"scroll_x"] ? [step[@"scroll_x"] intValue] : (step[@"delta_x"] ? [step[@"delta_x"] intValue] : 0);
                if (TryPostIoHidScroll(pt, dy, dx)) {
                    usedIoHidBackend = YES;
                    PostedAt = NowMs(); ActionStarted = YES;
                } else {
                    NSMutableDictionary *dArgs = makeStepDesktopArgs(step);
                    dArgs[@"name"] = @"scroll";
                    DesktopAction(dArgs);
                }
                [executed addObject:@{@"index": @(i), @"kind": kind, @"ok": @YES}];
            } else if (([kind isEqualToString:@"drag"] || [kind isEqualToString:@"desktop_drag"])
                       && ([pointerBackend isEqualToString:@"ioHIDPostEvent"] || [pointerBackend isEqualToString:@"auto"])
                       && step[@"from_x"] && step[@"from_y"] && step[@"to_x"] && step[@"to_y"]) {
                CGPoint p1 = CGPointMake([step[@"from_x"] doubleValue], [step[@"from_y"] doubleValue]);
                CGPoint p2 = CGPointMake([step[@"to_x"] doubleValue], [step[@"to_y"] doubleValue]);
                if (TryPostIoHidDrag(p1, p2)) {
                    usedIoHidBackend = YES;
                    PostedAt = NowMs(); ActionStarted = YES;
                } else {
                    NSMutableDictionary *dArgs = makeStepDesktopArgs(step);
                    dArgs[@"name"] = @"drag";
                    DesktopAction(dArgs);
                }
                [executed addObject:@{@"index": @(i), @"kind": kind, @"ok": @YES}];
            } else {
                if ([kind isEqualToString:@"type_text"] || [kind isEqualToString:@"type"] || [kind isEqualToString:@"desktop_type_text"]) {
                    if (!disabledPeriodSub) {
                        CFPreferencesSetAppValue(CFSTR("NSAutomaticPeriodSubstitutionEnabled"), kCFBooleanFalse, kCFPreferencesAnyApplication);
                        disabledPeriodSub = YES;
                    }
                }
                NSMutableDictionary *dArgs = makeStepDesktopArgs(step);
                if ([kind isEqualToString:@"double_click"]) {
                    dArgs[@"name"] = @"click"; dArgs[@"click_count"] = @2;
                } else if ([kind isEqualToString:@"triple_click"]) {
                    dArgs[@"name"] = @"click"; dArgs[@"click_count"] = @3;
                } else if ([kind isEqualToString:@"right_click"]) {
                    dArgs[@"name"] = @"click"; dArgs[@"mouse_button"] = @"right";
                } else if ([kind isEqualToString:@"desktop_click"]) {
                    dArgs[@"name"] = @"click";
                } else if ([kind isEqualToString:@"desktop_scroll"]) {
                    dArgs[@"name"] = @"scroll";
                } else if ([kind isEqualToString:@"desktop_paste"]) {
                    dArgs[@"name"] = @"paste";
                } else if ([kind isEqualToString:@"key"] || [kind isEqualToString:@"desktop_press_key"]) {
                    dArgs[@"name"] = @"press_key";
                } else if ([kind isEqualToString:@"type"] || [kind isEqualToString:@"desktop_type_text"]) {
                    dArgs[@"name"] = @"type_text";
                } else {
                    dArgs[@"name"] = kind;
                }
                DesktopAction(dArgs);
                [executed addObject:@{@"index": @(i), @"kind": kind, @"ok": @YES}];
            }
            if (i + 1 < steps.count && clickPacingSec > 0) Pause(clickPacingSec);
        }
    } @finally {
        if (isolateCursor) SetSystemCursorIsolated(NO);
        if (disabledPeriodSub) {
            CFPreferencesSetAppValue(CFSTR("NSAutomaticPeriodSubstitutionEnabled"), savedPeriodSub, kCFPreferencesAnyApplication);
        }
        if (savedPeriodSub) CFRelease(savedPeriodSub);
    }

    NSMutableDictionary *out = [@{
        @"ok": displayChangedAborted ? @NO : @YES,
        @"executedCount": @(executed.count),
        @"steps": executed,
        @"pointerBackend": usedIoHidBackend ? @"ioHIDPostEvent" : pointerBackend,
        @"displayChanged": displayChangedAborted ? @YES : @NO,
    } mutableCopy];
    if (hidAccel >= 0.0) out[@"hidPointerAcceleration"] = @(hidAccel);
    if (displayChangedAborted) {
        out[@"message"] = @"The pointer changed displays. Wait for a fresh picture.";
    }
    if (observeAfter) {
        double settleMs = [args[@"settleMs"] isKindOfClass:NSNumber.class] ? Numeric(args[@"settleMs"], 0, 1000) : 0.0;
        double eventDrivenCapMs = [args[@"eventDrivenCapMs"] isKindOfClass:NSNumber.class] ? Numeric(args[@"eventDrivenCapMs"], 0, 250) : 120.0;
        if (settleMs > 0) Pause(settleMs / 1000.0);
        double waitStartMs = NowMs();
        BOOL settledEarly = NO;
        if (DisplayPool && eventDrivenCapMs > 0) {
            double deadlineMs = waitStartMs + eventDrivenCapMs;
            while (NowMs() < deadlineMs) {
                uint64_t curSeq = [DisplayPool latestSequenceForDisplayId:targetObserveDisplay];
                if (curSeq > preActionFrameSeq) {
                    settledEarly = YES;
                    break;
                }
                HighResSleepSeconds(0.0005);
            }
        }
        double eventDrivenWaitMs = round((NowMs() - waitStartMs) * 100.0) / 100.0;
        NSMutableDictionary *obsArgs = [@{
            @"useResidentPool": @YES,
            @"imageDetail": Text(args[@"imageDetail"]).length ? args[@"imageDetail"] : @"fast",
            @"includeCursor": @YES,
            @"waitTimestampMs": settledEarly ? @0 : @(PostedAt),
            @"captureFps": @(callerCaptureFps),
        } mutableCopy];
        if (args[@"viewMode"]) obsArgs[@"viewMode"] = args[@"viewMode"];
        if (args[@"displayId"]) obsArgs[@"displayId"] = args[@"displayId"];
        NSDictionary *obs = DesktopState(obsArgs);
        out[@"observation"] = obs;
        out[@"preActionFrameSequence"] = @(preActionFrameSeq);
        out[@"tailFrameSequence"] = obs[@"frameSequence"] ?: @0;
        out[@"eventDrivenWaitMs"] = @(eventDrivenWaitMs);
        out[@"settledEarly"] = @(settledEarly);
        NSString *shotB64 = [obs[@"screenshot"] isKindOfClass:NSDictionary.class] ? Text(obs[@"screenshot"][@"data"]) : @"";
        out[@"tailImageBytes"] = @(shotB64.length > 0 ? (shotB64.length * 3) / 4 : 0);
    }
        return out;
    } @finally {
        // Resident SCStream remains warm at configured cadence without per-batch reconfiguration stalls.
    }
}

// --- Direct compressed AX tree + AXObserver incremental diff (D4-03 / D6-01) ---
static NSDictionary *AxState(NSDictionary *args) {
    Permissions(NO);
    NSDictionary *secureAx = SecureInputStatusEx(YES);
    if ([secureAx[@"active"] boolValue]) {
        Fail(@"AX inspection is blocked while macOS Secure Input is active.");
    }
    NSRunningApplication *target = nil;
    if ([args[@"pid"] isKindOfClass:NSNumber.class]) {
        target = [NSRunningApplication runningApplicationWithProcessIdentifier:(pid_t)[args[@"pid"] intValue]];
    }
    if (!target) target = NSWorkspace.sharedWorkspace.frontmostApplication;
    if (!target || target.terminated) Fail(@"No active application available for AX inspection");
    if (IsPrivacyProtectedBundleId(target.bundleIdentifier)) {
        Fail(@"AX inspection is blocked on privacy-protected applications");
    }
    AXUIElementRef appRef = AXUIElementCreateApplication(target.processIdentifier);
    @try {
        if (args[@"inspectLimit"]) {
            NSUInteger limit = (NSUInteger)Numeric(args[@"inspectLimit"], 1, 100);
            if (target.processIdentifier != NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier) Fail(@"Foreground changed");
            id window = CopyAttribute(appRef, kAXFocusedWindowAttribute);
            NSMutableArray *nodes = [NSMutableArray array];
            NSUInteger budget = 0;
            BOOL truncated = NO;
            if (IsElement(window)) {
                CGWindowID expected = [args[@"inspectWindowId"] unsignedIntValue];
                if (!expected || WindowIdentifier((__bridge AXUIElementRef)window) != expected) {
                    return @{@"redacted": @YES};
                }
                WalkWithLimit((__bridge AXUIElementRef)window, @"w0", 0, nodes, &budget, &truncated, limit * 2, 16000);
            }
            NSDictionary *stats = nil;
            NSArray *compact = CompressAxTreeNodes(nodes, &stats);
            return @{@"pid": @(target.processIdentifier), @"elements": [compact subarrayWithRange:NSMakeRange(0, MIN(limit, compact.count))]};
        }
        AcquireAxEnablementAssertion(target.processIdentifier, appRef);
        BOOL forceRefresh = [args[@"forceRefresh"] isKindOfClass:NSNumber.class] && [args[@"forceRefresh"] boolValue];
        BOOL incrementalAx = ![args[@"incrementalAx"] isKindOfClass:NSNumber.class] || [args[@"incrementalAx"] boolValue];
        BOOL includeMenubar = [args[@"includeMenubar"] isKindOfClass:NSNumber.class] && [args[@"includeMenubar"] boolValue];
        AxPidObserverEntry *obs = AxObserversByPid[@(target.processIdentifier)];
        NSDictionary *cached = AxRevisionCacheByPid[@(target.processIdentifier)];
        NSDictionary *axProfile = AppSpecificAxProfile(target.bundleIdentifier ?: @"");
        BOOL voiceOverOn = IsVoiceOverActive();
        // True event-driven AXObserver cache hit: when the observer has seen no mutations
        // since the last walk, skip recursive Walk() completely and return an incremental 0-diff hit.
        if (!forceRefresh && incrementalAx && obs && !obs.dirty && cached && cached[@"nodes"] && cached[@"stats"]) {
            uint64_t rev = [cached[@"revision"] unsignedLongLongValue];
            return @{
                @"pid": @(target.processIdentifier),
                @"bundleId": target.bundleIdentifier ?: @"",
                @"appName": target.localizedName ?: @"",
                @"voiceOverActive": @(voiceOverOn),
                @"appAxProfile": axProfile,
                @"axRevision": @(rev),
                @"observerActive": @YES,
                @"observerEventCount": @(obs.changeCount),
                @"axCompression": cached[@"stats"],
                @"axDiff": @{
                    @"revision": @(rev),
                    @"incremental": @YES,
                    @"cacheHit": @YES,
                    @"changedCount": @0,
                    @"removedCount": @0,
                    @"changedNodes": @[],
                    @"removedPaths": @[],
                },
                @"elements": cached[@"nodes"],
                @"webMarkdown": cached[@"webMarkdown"] ?: @"",
                @"treeTruncated": cached[@"truncated"] ?: @NO,
            };
        }
        if ([axProfile[@"requiresEnhancedUI"] boolValue]) {
            AXUIElementSetAttributeValue(appRef, CFSTR("AXEnhancedUserInterface"), kCFBooleanTrue);
        }
        id focusedWin = CopyAttribute(appRef, kAXFocusedWindowAttribute);
        if (!IsElement(focusedWin)) {
            NSArray *wins = Children(appRef, kAXWindowsAttribute);
            if (wins.count && IsElement(wins.firstObject)) focusedWin = wins.firstObject;
        }
        NSMutableArray *rawNodes = [NSMutableArray array];
        NSUInteger budget = 0;
        BOOL truncated = NO;
        NSUInteger profileMaxRaw = [axProfile[@"maxRawNodes"] isKindOfClass:NSNumber.class]
            ? (NSUInteger)[axProfile[@"maxRawNodes"] unsignedIntegerValue]
            : 1600;
        NSUInteger maxRawNodes = [args[@"maxRawNodes"] isKindOfClass:NSNumber.class]
            ? (NSUInteger)Numeric(args[@"maxRawNodes"], 100, 4000)
            : profileMaxRaw;
        if (IsElement(focusedWin)) {
            WalkWithLimit((__bridge AXUIElementRef)focusedWin, @"w0", 0, rawNodes, &budget, &truncated, maxRawNodes, 240000);
        }
        if (includeMenubar) {
            id menubar = CopyAttribute(appRef, kAXMenuBarAttribute);
            if (IsElement(menubar)) Walk((__bridge AXUIElementRef)menubar, @"menubar", 0, rawNodes, &budget, &truncated);
        }
        NSSet<NSString *> *priorityRoles = [NSSet setWithArray:([axProfile[@"priorityRoles"] isKindOfClass:NSArray.class] ? axProfile[@"priorityRoles"] : @[])];
        NSDictionary *stats = nil;
        NSArray<NSDictionary *> *compressed = CompressAxTreeNodes(rawNodes, &stats);
        if (priorityRoles.count > 0 && compressed.count > 0) {
            NSMutableArray<NSDictionary *> *tagged = [NSMutableArray arrayWithCapacity:compressed.count];
            for (NSDictionary *n in compressed) {
                NSString *role = Text(n[@"role"]);
                if ([priorityRoles containsObject:role]) {
                    NSMutableDictionary *m = [n mutableCopy];
                    m[@"profilePriority"] = @YES;
                    [tagged addObject:m];
                } else {
                    [tagged addObject:n];
                }
            }
            compressed = tagged;
        }
        uint64_t rev = 0;
        NSDictionary *diff = ComputeAxIncrementalDiff(target.processIdentifier, compressed, &rev);
        NSString *webMarkdown = [axProfile[@"extractWebMarkdown"] boolValue]
            ? (ExtractWebAreaMarkdown(compressed) ?: @"")
            : @"";
        if (AxRevisionCacheByPid[@(target.processIdentifier)]) {
            NSMutableDictionary *enriched = [AxRevisionCacheByPid[@(target.processIdentifier)] mutableCopy];
            enriched[@"stats"] = stats ?: @{};
            enriched[@"truncated"] = truncated ? @YES : @NO;
            enriched[@"webMarkdown"] = webMarkdown;
            AxRevisionCacheByPid[@(target.processIdentifier)] = enriched;
        }
        obs = AxObserversByPid[@(target.processIdentifier)];
        return @{
            @"pid": @(target.processIdentifier),
            @"bundleId": target.bundleIdentifier ?: @"",
            @"appName": target.localizedName ?: @"",
            @"voiceOverActive": (voiceOverOn ? @YES : @NO),
            @"appAxProfile": axProfile,
            @"axRevision": @(rev),
            @"observerActive": (obs != nil ? @YES : @NO),
            @"observerEventCount": @(obs ? obs.changeCount : 0),
            @"axCompression": stats ?: @{},
            @"axDiff": diff ?: @{},
            @"elements": compressed,
            @"webMarkdown": webMarkdown,
            @"treeTruncated": (truncated ? @YES : @NO),
        };
    } @finally {
        CFRelease(appRef);
    }
}

static NSDictionary *ReleaseAxAssertions(void) {
    NSUInteger released = ReleaseAllAxEnablementAssertions();
    return @{@"released": @(released)};
}

static NSDictionary *SetCursorIsolationRpc(NSDictionary *args) {
    BOOL isolated = [args[@"isolated"] isKindOfClass:NSNumber.class] && [args[@"isolated"] boolValue];
    SetSystemCursorIsolated(isolated);
    return @{@"isolated": @(CursorCurrentlyIsolated)};
}

static NSDictionary *StartReviewRecordingRpc(NSDictionary *args) {
    NSString *path = Text(args[@"path"]);
    if (!path.length) Fail(@"startReviewRecording requires an output file path");
    NSInteger w = args[@"width"] ? (NSInteger)Numeric(args[@"width"], 64, 1920) : 960;
    NSInteger h = args[@"height"] ? (NSInteger)Numeric(args[@"height"], 64, 1080) : 540;
    NSInteger fps = args[@"fps"] ? (NSInteger)Numeric(args[@"fps"], 1, 30) : 5;
    if (!ActiveReviewRecorder) ActiveReviewRecorder = [ReviewVideoRecorder new];
    return [ActiveReviewRecorder startAtPath:path width:w height:h fps:fps];
}

static NSDictionary *AppendReviewFrameRpc(NSDictionary *args) {
    if (!ActiveReviewRecorder || !ActiveReviewRecorder.recording) {
        return @{@"appended": @NO, @"reason": @"not_recording"};
    }
    CGDirectDisplayID dispId = args[@"displayId"] ? (CGDirectDisplayID)[args[@"displayId"] unsignedIntValue] : CGMainDisplayID();
    CVPixelBufferRef pb = DisplayPool ? [DisplayPool copyLatestPixelBufferForDisplayId:dispId] : NULL;
    BOOL appended = NO;
    if (pb) {
        CIImage *ci = [CIImage imageWithCVPixelBuffer:pb];
        CGImageRef img = [SharedCIContext() createCGImage:ci fromRect:ci.extent];
        CVPixelBufferRelease(pb);
        if (img) {
            appended = [ActiveReviewRecorder appendCGImage:img];
            CGImageRelease(img);
        }
    } else {
        // Fallback: capture a fresh display frame cleanly through DesktopState if pool isn't warmed yet.
        NSDictionary *snap = DesktopState(@{@"useResidentPool": @YES, @"imageDetail": @"fast", @"includeCursor": @YES});
        (void)snap;
        appended = ActiveReviewRecorder.frameCount > 0;
    }
    return @{@"appended": appended ? @YES : @NO, @"frameCount": @(ActiveReviewRecorder.frameCount)};
}

static NSDictionary *AppendReviewAudioRpc(NSDictionary *args) {
    if (!ActiveReviewRecorder || !ActiveReviewRecorder.recording) {
        return @{@"appended": @NO, @"reason": @"not_recording"};
    }
    NSString *b64 = Text(args[@"pcmBase64"]);
    if (!b64.length) return @{@"appended": @NO, @"reason": @"empty_audio"};
    NSData *pcm = [[NSData alloc] initWithBase64EncodedString:b64 options:NSDataBase64DecodingIgnoreUnknownCharacters];
    if (!pcm || pcm.length < 2) return @{@"appended": @NO, @"reason": @"invalid_base64"};
    double rate = args[@"sampleRate"] ? Numeric(args[@"sampleRate"], 8000, 96000) : ActiveReviewRecorder.audioSampleRate;
    int ch = args[@"channels"] ? (int)Numeric(args[@"channels"], 1, 2) : ActiveReviewRecorder.audioChannels;
    NSString *direction = [args[@"direction"] isKindOfClass:NSString.class] ? args[@"direction"] : @"uplink";
    BOOL ok = [ActiveReviewRecorder appendPcm16Bytes:pcm.bytes byteLength:pcm.length sampleRate:rate channels:ch direction:direction];
    return @{@"appended": ok ? @YES : @NO, @"audioSampleCount": @(ActiveReviewRecorder.audioSampleCount), @"mixedSamples": @(ActiveReviewRecorder.mixSamples.length / sizeof(int32_t))};
}

static NSDictionary *StopReviewRecordingRpc(void) {
    if (!ActiveReviewRecorder) return @{@"recording": @NO, @"frameCount": @0};
    return [ActiveReviewRecorder stop];
}

static NSDictionary *Appshot(NSDictionary *args) {
    Permissions(YES); Check();
    NSArray *infos = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
    CGWindowID requested = args[@"windowId"] ? (CGWindowID)Numeric(args[@"windowId"], 1, UINT32_MAX) : kCGNullWindowID;
    pid_t process = args[@"processId"] ? (pid_t)Numeric(args[@"processId"], 1, INT32_MAX) : NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier;
    NSDictionary *selected = nil;
    for (NSDictionary *info in infos) {
        if ([info[(__bridge NSString *)kCGWindowLayer] integerValue] != 0) continue;
        if (requested != kCGNullWindowID ? [info[(__bridge NSString *)kCGWindowNumber] unsignedIntValue] != requested
            : [info[(__bridge NSString *)kCGWindowOwnerPID] intValue] != process) continue;
        CGRect frame; if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)info[(__bridge NSString *)kCGWindowBounds], &frame) || frame.size.width <= 0 || frame.size.height <= 0) continue;
        selected = info; break;
    }
    if (!selected) Fail(@"The selected application window is no longer available");
    process = [selected[(__bridge NSString *)kCGWindowOwnerPID] intValue];
    NSRunningApplication *running = [NSRunningApplication runningApplicationWithProcessIdentifier:process];
    if (!running || running.terminated || process == getpid() || !running.bundleURL) Fail(@"The selected application is no longer available");
    NSDictionary *identity = Identity(running, running.bundleURL.path);
    CGWindowID identifier = [selected[(__bridge NSString *)kCGWindowNumber] unsignedIntValue];
    CGRect bounds; if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)selected[(__bridge NSString *)kCGWindowBounds], &bounds)) Fail(@"The selected window has no capture bounds");
    AppshotWindowDiagnostic(@"selected", process, identifier, bounds, infos);
    NSMutableDictionary *context = [@{@"capturedAt": @(NowMs()), @"appName": running.localizedName ?: @"Application", @"pid": @(process), @"windowId": @(identifier),
        @"windowTitle": Text(selected[(__bridge NSString *)kCGWindowName]), @"bounds": Rectangle(bounds)} mutableCopy];
    if (running.bundleIdentifier.length) context[@"bundleId"] = running.bundleIdentifier;
    AXUIElementRef application = AXUIElementCreateApplication(process);
    id root = nil; NSMutableArray *nodes = [NSMutableArray array]; BOOL truncated = NO;
    @try {
        for (id window in Children(application, kAXWindowsAttribute)) {
            if (!IsElement(window)) continue;
            CGWindowID candidate = WindowIdentifier((__bridge AXUIElementRef)window);
            if ((identifier != kCGNullWindowID && candidate == identifier)
                || (candidate == kCGNullWindowID && SameRectangle(ElementBounds((__bridge AXUIElementRef)window), bounds))) { root = window; break; }
        }
        if (root) {
            NSUInteger budget = 0; Walk((__bridge AXUIElementRef)root, [NSString stringWithFormat:@"w%u", identifier], 0, nodes, &budget, &truncated);
            NSMutableArray *lines = [NSMutableArray array];
            for (NSDictionary *node in nodes) {
                NSMutableArray *parts = [NSMutableArray array];
                for (NSString *key in @[@"role", @"title", @"label", @"value", @"description"]) if (Text(node[key]).length) [parts addObject:node[key]];
                if (parts.count) [lines addObject:[parts componentsJoinedByString:@" · "]];
            }
            NSString *tree = [lines componentsJoinedByString:@"\n"]; if (tree.length > 50000) { tree = [tree substringToIndex:50000]; truncated = YES; }
            context[@"accessibilityText"] = tree; context[@"treeTruncated"] = truncated ? @YES : @NO;
            NSString *document = Attribute((__bridge AXUIElementRef)root, kAXDocumentAttribute);
            if (document.length) context[@"url"] = document;
            id focused = CopyAttribute(application, kAXFocusedUIElementAttribute);
            if (IsElement(focused) && ![Attribute((__bridge AXUIElementRef)focused, kAXSubroleAttribute) isEqualToString:@"AXSecureTextField"]) {
                id window = CopyAttribute((__bridge AXUIElementRef)focused, kAXWindowAttribute);
                if (IsElement(window) && WindowIdentifier((__bridge AXUIElementRef)window) == identifier) {
                    NSString *selection = Attribute((__bridge AXUIElementRef)focused, kAXSelectedTextAttribute);
                    if (selection.length) context[@"selectedText"] = selection;
                }
            }
        } else context[@"accessibilityUnavailableReason"] = @"The selected window does not expose an accessibility tree";
        // Attachment captures keep the lossless PNG contract their consumers validate.
        NSDictionary *image = Capture(process, identifier, bounds, NO, CaptureOptionsFromArgs(args, NO));
        VerifiedApplication(identity);
        NSArray *fresh = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
        if (!SelectWindow(fresh, process, identifier, bounds)) {
            AppshotWindowDiagnostic(@"post-validation-rejected", process, identifier, bounds, fresh);
            Fail(@"The selected window moved or closed during capture; capture it again");
        }
        if (root) {
            NSMutableArray *confirmed = [NSMutableArray array]; NSUInteger budget = 0; BOOL changedTruncated = NO;
            Walk((__bridge AXUIElementRef)root, [NSString stringWithFormat:@"w%u", identifier], 0, confirmed, &budget, &changedTruncated);
            context[@"observationChanged"] = ((![nodes isEqualToArray:confirmed] || truncated != changedTruncated) ? @YES : @NO);
        }
        Check();
        if (!args[@"soundEnabled"] || [args[@"soundEnabled"] boolValue]) {
            NSString *soundPath = @"/System/Library/Components/CoreAudio.component/Contents/SharedSupport/SystemSounds/system/Screen Capture.aif";
            NSSound *sound = [[NSSound alloc] initWithContentsOfFile:soundPath byReference:YES];
            if (sound) [sound play];
        }
        return @{@"screenshot": image, @"context": context};
    } @finally { CFRelease(application); }
}
static inline int16_t AudioSampleToInt16(float sample) {
    sample = fmaxf(-1, fminf(1, sample));
    return (int16_t)lrintf(sample < 0 ? sample * 32768.0f : sample * 32767.0f);
}
@interface AudioCapture : NSObject <SCStreamOutput, SCStreamDelegate>
@property(nonatomic) SCStream *stream;
@property(nonatomic) NSFileHandle *file;
@property(nonatomic) dispatch_queue_t queue;
@property(nonatomic) NSUInteger dataBytes;
@property(nonatomic) NSUInteger limitBytes;
@property(nonatomic) BOOL done;
@property(nonatomic) BOOL limitReached;
@property(nonatomic) BOOL stopRequested;
@property(nonatomic) NSError *error;
@end
@implementation AudioCapture
- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error { (void)stream; self.error = error; self.done = YES; }
- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)buffer ofType:(SCStreamOutputType)type {
    (void)stream;
    if (type != SCStreamOutputTypeAudio || self.done || !CMSampleBufferIsValid(buffer)) return;
    CMFormatDescriptionRef description = CMSampleBufferGetFormatDescription(buffer);
    const AudioStreamBasicDescription *format = description ? CMAudioFormatDescriptionGetStreamBasicDescription(description) : NULL;
    if (!format || format->mFormatID != kAudioFormatLinearPCM || !(format->mFormatFlags & kAudioFormatFlagIsFloat) || format->mBitsPerChannel != 32) return;
    CMBlockBufferRef block = CMSampleBufferGetDataBuffer(buffer);
    if (!block) return;
    size_t lengthAtOffset = 0, totalLength = 0; char *bytes = NULL;
    if (CMBlockBufferGetDataPointer(block, 0, &lengthAtOffset, &totalLength, &bytes) != kCMBlockBufferNoErr || !bytes || lengthAtOffset != totalLength) return;
    const float *source = (const float *)bytes;
    NSUInteger floats = totalLength / sizeof(float);
    if (!floats) return;
    UInt32 channels = format->mChannelsPerFrame ? format->mChannelsPerFrame : 1;
    BOOL planar = (format->mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0;
    NSMutableData *pcm = [NSMutableData data];
    int16_t pair[2];
    if (channels >= 2 && planar) {
        NSUInteger frames = floats / channels;
        for (NSUInteger frame = 0; frame < frames; frame++) {
            pair[0] = AudioSampleToInt16(source[frame]); pair[1] = AudioSampleToInt16(source[frames + frame]);
            [pcm appendBytes:pair length:sizeof(pair)];
        }
    } else if (channels >= 2) {
        NSUInteger frames = floats / channels;
        for (NSUInteger frame = 0; frame < frames; frame++) {
            pair[0] = AudioSampleToInt16(source[frame * channels]); pair[1] = AudioSampleToInt16(source[frame * channels + 1]);
            [pcm appendBytes:pair length:sizeof(pair)];
        }
    } else {
        for (NSUInteger index = 0; index < floats; index++) {
            pair[0] = AudioSampleToInt16(source[index]); pair[1] = pair[0];
            [pcm appendBytes:pair length:sizeof(pair)];
        }
    }
    if (!pcm.length || self.dataBytes >= self.limitBytes) { if (self.dataBytes >= self.limitBytes) { self.limitReached = YES; self.done = YES; } return; }
    if (self.dataBytes + pcm.length > self.limitBytes) {
        NSUInteger allowed = self.limitBytes - self.dataBytes; allowed -= allowed % (2 * sizeof(int16_t));
        [pcm setLength:allowed]; self.limitReached = YES;
    }
    if (pcm.length) { [self.file writeData:pcm]; self.dataBytes += pcm.length; }
    if (self.limitReached || self.dataBytes >= self.limitBytes) self.done = YES;
}
@end
static NSData *WavHeader(NSUInteger dataBytes) {
    unsigned char header[44] = {0};
    memcpy(header, "RIFF", 4); memcpy(header + 8, "WAVEfmt ", 8); memcpy(header + 36, "data", 4);
    UInt32 riff = (UInt32)(36 + dataBytes), size = (UInt32)dataBytes, rate = 24000, byteRate = 24000 * 4, fmtSize = 16;
    UInt16 audioFormat = 1, channels = 2, alignment = 4, bits = 16;
    memcpy(header + 4, &riff, 4); memcpy(header + 16, &fmtSize, 4); memcpy(header + 20, &audioFormat, 2);
    memcpy(header + 22, &channels, 2); memcpy(header + 24, &rate, 4); memcpy(header + 28, &byteRate, 4);
    memcpy(header + 32, &alignment, 2); memcpy(header + 34, &bits, 2); memcpy(header + 40, &size, 4);
    return [NSData dataWithBytes:header length:sizeof(header)];
}
static NSDictionary *RecordAudio(NSDictionary *args, NSData *leftover) {
    Permissions(YES);
    NSString *path = Text(args[@"path"]);
    if (!path.length || path.length > 4096) Fail(@"Audio recording needs an output path");
    double milliseconds = Numeric(args[@"maxDurationMs"], 100, 300000);
    OperationDeadline = milliseconds / 1000 + 20;
    __block BOOL found = NO; __block SCShareableContent *content = nil; __block NSError *failure = nil;
    [SCShareableContent getShareableContentExcludingDesktopWindows:YES onScreenWindowsOnly:NO completionHandler:^(SCShareableContent *value, NSError *error) {
        dispatch_async(dispatch_get_main_queue(), ^{ content = value; failure = error; found = YES; });
    }];
    WaitUntil(^BOOL { return found; }, 4);
    if (failure || !content || !content.displays.count) Fail(@"ScreenCaptureKit could not enumerate displays for audio capture");
    SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:content.displays.firstObject excludingWindows:@[]];
    SCStreamConfiguration *configuration = [SCStreamConfiguration new];
    configuration.capturesAudio = YES; configuration.sampleRate = 24000; configuration.channelCount = 2;
    configuration.excludesCurrentProcessAudio = YES;
    AudioCapture *capture = [AudioCapture new];
    capture.limitBytes = (NSUInteger)(milliseconds / 1000 * 24000 * 4);
    capture.queue = dispatch_queue_create("computer-use.audio.output", DISPATCH_QUEUE_SERIAL);
    if (![NSFileManager.defaultManager createFileAtPath:path contents:nil attributes:nil]) Fail(@"Audio recording output could not be created");
    capture.file = [NSFileHandle fileHandleForWritingAtPath:path];
    if (!capture.file) Fail(@"Audio recording output could not be opened");
    [capture.file writeData:WavHeader(0)];
    capture.stream = [[SCStream alloc] initWithFilter:filter configuration:configuration delegate:capture];
    NSError *outputError = nil;
    if (![capture.stream addStreamOutput:capture type:SCStreamOutputTypeAudio sampleHandlerQueue:capture.queue error:&outputError]) {
        [capture.file closeFile]; [NSFileManager.defaultManager removeItemAtPath:path error:nil];
        Fail(@"ScreenCaptureKit audio output could not be attached");
    }
    __block BOOL started = NO; __block NSError *startError = nil;
    [capture.stream startCaptureWithCompletionHandler:^(NSError *error) { dispatch_async(dispatch_get_main_queue(), ^{ startError = error; started = YES; }); }];
    WaitUntil(^BOOL { return started || capture.done; }, 5);
    if (startError || (!started && capture.done)) {
        [capture.file closeFile]; [NSFileManager.defaultManager removeItemAtPath:path error:nil];
        Fail(@"System audio capture could not start");
    }
    fprintf(stderr, "klaus-audio-recording-started\n");
    dispatch_source_t stdinSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, STDIN_FILENO, 0, dispatch_get_main_queue());
    NSMutableData *pending = leftover.length ? [leftover mutableCopy] : [NSMutableData data];
    const BOOL alreadyStopped = [[[NSString alloc] initWithData:pending encoding:NSUTF8StringEncoding] containsString:@"\"stop\":true"];
    dispatch_source_set_event_handler(stdinSource, ^{
        char buffer[256]; ssize_t count = read(STDIN_FILENO, buffer, sizeof(buffer));
        if (count < 0) return;
        if (count == 0) { capture.stopRequested = YES; dispatch_source_cancel(stdinSource); return; }
        [pending appendBytes:buffer length:(NSUInteger)count];
        if (pending.length > 4096) [pending setLength:4096];
        if ([[[NSString alloc] initWithData:pending encoding:NSUTF8StringEncoding] containsString:@"\"stop\":true"]) {
            capture.stopRequested = YES; dispatch_source_cancel(stdinSource);
        }
    });
    dispatch_source_set_cancel_handler(stdinSource, ^{ capture.stopRequested = YES; });
    dispatch_resume(stdinSource);
    if (alreadyStopped) { capture.stopRequested = YES; dispatch_source_cancel(stdinSource); }
    @try {
        while (!capture.stopRequested && !capture.done) { Check(); Pause(0.05); }
        __block BOOL stopped = NO;
        [capture.stream stopCaptureWithCompletionHandler:^(NSError *error) { (void)error; dispatch_async(dispatch_get_main_queue(), ^{ stopped = YES; }); }];
        double drain = CFAbsoluteTimeGetCurrent() + 0.5;
        while (!stopped && CFAbsoluteTimeGetCurrent() < drain) [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.01]];
        dispatch_sync(capture.queue, ^{});
        if (capture.error && !capture.stopRequested && !capture.limitReached) Fail(@"System audio capture failed");
        [capture.file seekToFileOffset:0]; [capture.file writeData:WavHeader(capture.dataBytes)]; [capture.file closeFile];
        Check();
        return @{@"path": path, @"durationMs": @((NSUInteger)(capture.dataBytes / 96.0)), @"sampleRate": @24000,
            @"channels": @2, @"bytes": @(capture.dataBytes + 44), @"limitReached": @(capture.limitReached)};
    } @catch (NSException *error) {
        dispatch_source_cancel(stdinSource);
        @try { [capture.stream stopCaptureWithCompletionHandler:^(NSError *streamError) { (void)streamError; }]; } @catch (NSException *ignored) { (void)ignored; }
        @try { [capture.file closeFile]; } @catch (NSException *ignored) { (void)ignored; }
        [NSFileManager.defaultManager removeItemAtPath:path error:nil];
        @throw error;
    }
}
// Long-lived escape watch: reports the physical Escape key as framed stdout
// events until the host stops it. The tap is listen-only, and input this
// helper posts itself carries the kCGEventSourceUserData mark, so the model
// can never stop its own turn by pressing a key it sent.
static void EmitWatchFrame(NSDictionary *frame) {
    NSData *output = [NSJSONSerialization dataWithJSONObject:frame options:0 error:nil];
    if (!output) return;
    NSMutableData *line = [output mutableCopy];
    const unsigned char newline = '\n'; [line appendBytes:&newline length:1];
    const unsigned char *bytes = line.bytes; NSUInteger offset = 0;
    while (offset < line.length) { ssize_t written = write(STDOUT_FILENO, bytes + offset, line.length - offset); if (written <= 0) break; offset += (NSUInteger)written; }
}
@interface EscapeWatch : NSObject
@property(nonatomic) CFMachPortRef tap;
@property(nonatomic) CFRunLoopSourceRef source;
@property(nonatomic) BOOL stopRequested;
@property(nonatomic) double lastEscapeAt;
@end
@implementation EscapeWatch
@end
static CGEventRef EscapeTapCallback(CGEventTapProxy proxy, CGEventType type, CGEventRef event, void *context) {
    (void)proxy;
    EscapeWatch *watch = (__bridge EscapeWatch *)context;
    if (watch.stopRequested) return event;
    if (type == kCGEventTapDisabledByTimeout) {
        // A starved tap is re-armed; the host logs the hiccup.
        if (watch.tap) CGEventTapEnable(watch.tap, true);
        EmitWatchFrame(@{@"event": @"tapDisabled", @"reason": @"timeout"});
        return event;
    }
    if (type == kCGEventTapDisabledByUserInput) {
        EmitWatchFrame(@{@"event": @"unavailable", @"reason": @"native-input-access-lost"});
        watch.stopRequested = YES;
        return event;
    }
    if (type == kCGEventKeyDown && CGEventGetIntegerValueField(event, kCGKeyboardEventKeycode) == 53) {
        if (CGEventGetIntegerValueField(event, kCGEventSourceUserData) == 0x4b4c4155) return event;
        double now = CFAbsoluteTimeGetCurrent();
        if (now - watch.lastEscapeAt < 1.0) return event;
        watch.lastEscapeAt = now;
        EmitWatchFrame(@{@"event": @"escape"});
    }
    return event;
}
static void WatchEscape(NSData *leftover) {
    if (!CGPreflightListenEventAccess()) {
        EmitWatchFrame(@{@"event": @"unavailable", @"reason": @"macos-input-monitoring-permission-required"});
        return;
    }
    EscapeWatch *watch = [EscapeWatch new];
    CGEventMask mask = CGEventMaskBit(kCGEventKeyDown);
    watch.tap = CGEventTapCreate(kCGHIDEventTap, kCGHeadInsertEventTap, kCGEventTapOptionListenOnly, mask, EscapeTapCallback, (__bridge void *)watch);
    if (!watch.tap) { EmitWatchFrame(@{@"event": @"unavailable", @"reason": @"macos-event-tap-refused"}); return; }
    watch.source = CFMachPortCreateRunLoopSource(NULL, watch.tap, 0);
    if (!watch.source) {
        CFMachPortInvalidate(watch.tap); CFRelease(watch.tap); watch.tap = NULL;
        EmitWatchFrame(@{@"event": @"unavailable", @"reason": @"macos-event-tap-source-failed"}); return;
    }
    CFRunLoopAddSource(CFRunLoopGetMain(), watch.source, kCFRunLoopCommonModes);
    CGEventTapEnable(watch.tap, true);
    fprintf(stderr, "klaus-escape-watch-started\n");
    dispatch_source_t stdinSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, STDIN_FILENO, 0, dispatch_get_main_queue());
    NSMutableData *pending = leftover.length ? [leftover mutableCopy] : [NSMutableData data];
    const BOOL alreadyStopped = [[[NSString alloc] initWithData:pending encoding:NSUTF8StringEncoding] containsString:@"\"stop\":true"];
    dispatch_source_set_event_handler(stdinSource, ^{
        char buffer[256]; ssize_t count = read(STDIN_FILENO, buffer, sizeof(buffer));
        if (count < 0) return;
        if (count == 0) { watch.stopRequested = YES; dispatch_source_cancel(stdinSource); return; }
        [pending appendBytes:buffer length:(NSUInteger)count];
        if (pending.length > 4096) [pending setLength:4096];
        if ([[[NSString alloc] initWithData:pending encoding:NSUTF8StringEncoding] containsString:@"\"stop\":true"]) {
            watch.stopRequested = YES; dispatch_source_cancel(stdinSource);
        }
    });
    dispatch_source_set_cancel_handler(stdinSource, ^{ watch.stopRequested = YES; });
    dispatch_resume(stdinSource);
    if (alreadyStopped) { watch.stopRequested = YES; dispatch_source_cancel(stdinSource); }
    // The tap and the stdin source both live on the main run loop; pump it
    // until the host stops the watch, the parent dies, or a day has passed.
    double limit = CFAbsoluteTimeGetCurrent() + 24 * 3600;
    while (!watch.stopRequested && !Cancelled && getppid() == Parent && CFAbsoluteTimeGetCurrent() < limit) {
        [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.2]];
    }
    dispatch_source_cancel(stdinSource);
    CGEventTapEnable(watch.tap, false);
    CFRunLoopRemoveSource(CFRunLoopGetMain(), watch.source, kCFRunLoopCommonModes);
    CFMachPortInvalidate(watch.tap);
    CFRelease(watch.source); CFRelease(watch.tap); watch.tap = NULL; watch.source = NULL;
    EmitWatchFrame(@{@"event": @"stopped"});
}
// Long-lived locked-use watch: while a turn runs on a screen this helper family
// unlocked itself, any physical (unmarked) keyboard or mouse input immediately
// re-locks the session and reports one framed event, then the watch ends. Input
// the helpers post themselves carries the kCGEventSourceUserData mark and never
// triggers the re-lock. The lock verification runs on the main pump instead of
// inside the tap callback so the tap never stalls.
@interface LockedUseWatch : NSObject
@property(nonatomic) CFMachPortRef tap;
@property(nonatomic) CFRunLoopSourceRef source;
@property(nonatomic) BOOL stopRequested;
@property(nonatomic) BOOL fired;
@property(nonatomic) BOOL chordPosted;
@property(nonatomic) double armedAt;
@end
@implementation LockedUseWatch
@end
/// The standard lock chord (control+command+Q), marked as this family's own input.
static BOOL PostLockChord(void) {
    CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStatePrivate);
    CGEventRef down = CGEventCreateKeyboardEvent(source, 12, true), up = CGEventCreateKeyboardEvent(source, 12, false);
    if (source) CFRelease(source);
    if (!down || !up) { if (down) CFRelease(down); if (up) CFRelease(up); return NO; }
    CGEventFlags flags = kCGEventFlagMaskControl | kCGEventFlagMaskCommand;
    CGEventSetFlags(down, flags); CGEventSetFlags(up, flags);
    CGEventSetIntegerValueField(down, kCGEventSourceUserData, 0x4b4c4155);
    CGEventSetIntegerValueField(up, kCGEventSourceUserData, 0x4b4c4155);
    CGEventPost(kCGHIDEventTap, down); CGEventPost(kCGHIDEventTap, up);
    CFRelease(down); CFRelease(up);
    return YES;
}
static BOOL ScreenIsLockedNow(void) {
    NSDictionary *session = CFBridgingRelease(CGSessionCopyCurrentDictionary());
    if (![session isKindOfClass:NSDictionary.class]) return NO;
    return [session[@"CGSSessionScreenIsLocked"] boolValue];
}
static CGEventRef LockedUseTapCallback(CGEventTapProxy proxy, CGEventType type, CGEventRef event, void *context) {
    (void)proxy;
    LockedUseWatch *watch = (__bridge LockedUseWatch *)context;
    if (watch.stopRequested) return event;
    if (type == kCGEventTapDisabledByTimeout) {
        // A starved tap is re-armed; the host logs the hiccup.
        if (watch.tap) CGEventTapEnable(watch.tap, true);
        EmitWatchFrame(@{@"event": @"tapDisabled", @"reason": @"timeout"});
        return event;
    }
    if (type == kCGEventTapDisabledByUserInput) {
        EmitWatchFrame(@{@"event": @"unavailable", @"reason": @"native-input-access-lost"});
        watch.stopRequested = YES;
        return event;
    }
    if (watch.fired) return event;
    // Automation's own input is marked; an unmarked event is a person.
    if (CGEventGetIntegerValueField(event, kCGEventSourceUserData) == 0x4b4c4155) return event;
    // Events racing the arm (the unlock keystroke's tail, session transition
    // noise) land inside the grace window and are not treated as a person.
    if (CFAbsoluteTimeGetCurrent() - watch.armedAt < 1.5) return event;
    watch.fired = YES;
    watch.chordPosted = PostLockChord();
    return event;
}
static void WatchLockedUse(NSData *leftover) {
    if (!CGPreflightListenEventAccess()) {
        EmitWatchFrame(@{@"event": @"unavailable", @"reason": @"macos-input-monitoring-permission-required"});
        return;
    }
    LockedUseWatch *watch = [LockedUseWatch new];
    CGEventMask mask = CGEventMaskBit(kCGEventKeyDown) | CGEventMaskBit(kCGEventLeftMouseDown)
        | CGEventMaskBit(kCGEventRightMouseDown) | CGEventMaskBit(kCGEventOtherMouseDown)
        | CGEventMaskBit(kCGEventScrollWheel) | CGEventMaskBit(kCGEventMouseMoved)
        | CGEventMaskBit(kCGEventLeftMouseDragged) | CGEventMaskBit(kCGEventRightMouseDragged)
        | CGEventMaskBit(kCGEventOtherMouseDragged);
    watch.tap = CGEventTapCreate(kCGHIDEventTap, kCGHeadInsertEventTap, kCGEventTapOptionListenOnly, mask, LockedUseTapCallback, (__bridge void *)watch);
    if (!watch.tap) { EmitWatchFrame(@{@"event": @"unavailable", @"reason": @"macos-event-tap-refused"}); return; }
    watch.source = CFMachPortCreateRunLoopSource(NULL, watch.tap, 0);
    if (!watch.source) {
        CFMachPortInvalidate(watch.tap); CFRelease(watch.tap); watch.tap = NULL;
        EmitWatchFrame(@{@"event": @"unavailable", @"reason": @"macos-event-tap-source-failed"}); return;
    }
    CFRunLoopAddSource(CFRunLoopGetMain(), watch.source, kCFRunLoopCommonModes);
    CGEventTapEnable(watch.tap, true);
    watch.armedAt = CFAbsoluteTimeGetCurrent();
    fprintf(stderr, "klaus-locked-use-watch-started\n");
    dispatch_source_t stdinSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, STDIN_FILENO, 0, dispatch_get_main_queue());
    NSMutableData *pending = leftover.length ? [leftover mutableCopy] : [NSMutableData data];
    const BOOL alreadyStopped = [[[NSString alloc] initWithData:pending encoding:NSUTF8StringEncoding] containsString:@"\"stop\":true"];
    dispatch_source_set_event_handler(stdinSource, ^{
        char buffer[256]; ssize_t count = read(STDIN_FILENO, buffer, sizeof(buffer));
        if (count < 0) return;
        if (count == 0) { watch.stopRequested = YES; dispatch_source_cancel(stdinSource); return; }
        [pending appendBytes:buffer length:(NSUInteger)count];
        if (pending.length > 4096) [pending setLength:4096];
        if ([[[NSString alloc] initWithData:pending encoding:NSUTF8StringEncoding] containsString:@"\"stop\":true"]) {
            watch.stopRequested = YES; dispatch_source_cancel(stdinSource);
        }
    });
    dispatch_source_set_cancel_handler(stdinSource, ^{ watch.stopRequested = YES; });
    dispatch_resume(stdinSource);
    if (alreadyStopped) { watch.stopRequested = YES; dispatch_source_cancel(stdinSource); }
    // The tap and the stdin source both live on the main run loop; pump it until
    // the watch reports, the host stops it, the parent dies, or a day has passed.
    double limit = CFAbsoluteTimeGetCurrent() + 24 * 3600;
    while (!watch.stopRequested && !Cancelled && getppid() == Parent && CFAbsoluteTimeGetCurrent() < limit) {
        [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.2]];
        if (watch.fired && !watch.stopRequested) {
            // Verify the re-lock on the pump, never inside the tap callback.
            BOOL relocked = NO;
            if (watch.chordPosted) {
                double verifyLimit = CFAbsoluteTimeGetCurrent() + 2.0;
                while (CFAbsoluteTimeGetCurrent() < verifyLimit) {
                    if (ScreenIsLockedNow()) { relocked = YES; break; }
                    [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.1]];
                }
            }
            EmitWatchFrame(@{@"event": @"physicalInput", @"relocked": @(relocked)});
            watch.stopRequested = YES;
        }
    }
    dispatch_source_cancel(stdinSource);
    CGEventTapEnable(watch.tap, false);
    CFRunLoopRemoveSource(CFRunLoopGetMain(), watch.source, kCFRunLoopCommonModes);
    CFMachPortInvalidate(watch.tap);
    CFRelease(watch.source); CFRelease(watch.tap); watch.tap = NULL; watch.source = NULL;
    EmitWatchFrame(@{@"event": @"stopped"});
}

@interface UserYieldWatch : NSObject
@property(nonatomic) CFMachPortRef tap;
@property(nonatomic) CFRunLoopSourceRef source;
@property(nonatomic) BOOL stopRequested;
@property(nonatomic) BOOL fired;
@property(nonatomic) BOOL hasAnchor;
@property(nonatomic) CGPoint anchorPoint;
@property(nonatomic) BOOL hasOwnPoint;
@property(nonatomic) CGPoint lastOwnPoint;
@property(nonatomic) double lastOwnEventAt;
@property(nonatomic) double armedAt;
@property(nonatomic) double graceSec;
@property(nonatomic) double moveThresholdPx;
@property(nonatomic) BOOL continuous;
@property(nonatomic) double lastEmitAt;
@property(nonatomic, copy) NSString *firedSource;
@property(nonatomic) BOOL tapTimedOut;
@property(nonatomic) BOOL accessLost;
@end
@implementation UserYieldWatch
@end
static CGEventRef UserYieldTapCallback(CGEventTapProxy proxy, CGEventType type, CGEventRef event, void *context) {
    (void)proxy;
    UserYieldWatch *watch = (__bridge UserYieldWatch *)context;
    if (watch.stopRequested) return event;
    if (type == kCGEventTapDisabledByTimeout) {
        if (watch.tap) CGEventTapEnable(watch.tap, true);
        watch.tapTimedOut = YES;
        return event;
    }
    if (type == kCGEventTapDisabledByUserInput) {
        watch.accessLost = YES;
        watch.stopRequested = YES;
        return event;
    }
    if (watch.fired) return event;
    const double now = CFAbsoluteTimeGetCurrent();
    if (watch.continuous && watch.lastEmitAt > 0.0 && (now - watch.lastEmitAt) < 0.15) {
        if (type == kCGEventMouseMoved) {
            watch.anchorPoint = CGEventGetLocation(event);
            watch.hasAnchor = YES;
        }
        return event;
    }
    // Automation's own events carry the helper stamp and must never trigger a yield.
    if (CGEventGetIntegerValueField(event, kCGEventSourceUserData) == 0x4b4c4155) {
        if (type == kCGEventMouseMoved || type == kCGEventLeftMouseDragged || type == kCGEventRightMouseDragged
            || type == kCGEventOtherMouseDragged || type == kCGEventLeftMouseDown || type == kCGEventRightMouseDown
            || type == kCGEventOtherMouseDown) {
            CGPoint pt = CGEventGetLocation(event);
            watch.lastOwnPoint = pt;
            watch.hasOwnPoint = YES;
            watch.lastOwnEventAt = now;
            watch.anchorPoint = pt;
            watch.hasAnchor = YES;
        }
        return event;
    }
    if (now - watch.armedAt < watch.graceSec) return event;
    if (type == kCGEventKeyDown) {
        // Physical Escape belongs to the higher-priority hard-stop watcher.
        if (CGEventGetIntegerValueField(event, kCGKeyboardEventKeycode) == 53) return event;
        watch.firedSource = @"keyboard";
        watch.fired = YES;
        return event;
    }
    if (type == kCGEventScrollWheel) {
        watch.firedSource = @"wheel";
        watch.fired = YES;
        return event;
    }
    if (type == kCGEventLeftMouseDown || type == kCGEventRightMouseDown || type == kCGEventOtherMouseDown
        || type == kCGEventLeftMouseDragged || type == kCGEventRightMouseDragged || type == kCGEventOtherMouseDragged) {
        watch.firedSource = @"click";
        watch.fired = YES;
        return event;
    }
    if (type == kCGEventMouseMoved) {
        CGPoint loc = CGEventGetLocation(event);
        if (watch.hasOwnPoint && (now - watch.lastOwnEventAt) < 0.12) {
            double ownDist = hypot(loc.x - watch.lastOwnPoint.x, loc.y - watch.lastOwnPoint.y);
            if (ownDist < watch.moveThresholdPx) return event;
        }
        if (!watch.hasAnchor) {
            watch.anchorPoint = loc;
            watch.hasAnchor = YES;
            return event;
        }
        double dist = hypot(loc.x - watch.anchorPoint.x, loc.y - watch.anchorPoint.y);
        if (dist >= watch.moveThresholdPx) {
            watch.anchorPoint = loc;
            watch.firedSource = @"pointer";
            watch.fired = YES;
        }
    }
    return event;
}
static void WatchUserYield(NSDictionary *args, NSData *leftover) {
    if (!CGPreflightListenEventAccess()) {
        EmitWatchFrame(@{@"event": @"unavailable", @"reason": @"macos-input-monitoring-permission-required"});
        return;
    }
    UserYieldWatch *watch = [UserYieldWatch new];
    double threshold = 24.0;
    if ([args[@"moveThresholdPx"] isKindOfClass:NSNumber.class]) {
        double v = [args[@"moveThresholdPx"] doubleValue];
        if (isfinite(v)) threshold = fmax(4.0, fmin(256.0, v));
    }
    double graceMs = 300.0;
    if ([args[@"graceMs"] isKindOfClass:NSNumber.class]) {
        double v = [args[@"graceMs"] doubleValue];
        if (isfinite(v)) graceMs = fmax(0.0, fmin(5000.0, v));
    }
    watch.moveThresholdPx = threshold;
    watch.graceSec = graceMs / 1000.0;
    watch.continuous = [args[@"continuous"] isKindOfClass:NSNumber.class] && [args[@"continuous"] boolValue];
    watch.lastEmitAt = 0.0;
    CGEventMask mask = CGEventMaskBit(kCGEventKeyDown) | CGEventMaskBit(kCGEventLeftMouseDown)
        | CGEventMaskBit(kCGEventRightMouseDown) | CGEventMaskBit(kCGEventOtherMouseDown)
        | CGEventMaskBit(kCGEventScrollWheel) | CGEventMaskBit(kCGEventMouseMoved)
        | CGEventMaskBit(kCGEventLeftMouseDragged) | CGEventMaskBit(kCGEventRightMouseDragged)
        | CGEventMaskBit(kCGEventOtherMouseDragged);
    watch.tap = CGEventTapCreate(kCGHIDEventTap, kCGHeadInsertEventTap, kCGEventTapOptionListenOnly, mask, UserYieldTapCallback, (__bridge void *)watch);
    if (!watch.tap) { EmitWatchFrame(@{@"event": @"unavailable", @"reason": @"macos-event-tap-refused"}); return; }
    watch.source = CFMachPortCreateRunLoopSource(NULL, watch.tap, 0);
    if (!watch.source) {
        CFMachPortInvalidate(watch.tap); CFRelease(watch.tap); watch.tap = NULL;
        EmitWatchFrame(@{@"event": @"unavailable", @"reason": @"macos-event-tap-source-failed"}); return;
    }
    CFRunLoopAddSource(CFRunLoopGetMain(), watch.source, kCFRunLoopCommonModes);
    CGEventTapEnable(watch.tap, true);
    watch.armedAt = CFAbsoluteTimeGetCurrent();
    fprintf(stderr, "klaus-user-yield-watch-started\n");
    fflush(stderr);
    dispatch_source_t stdinSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, STDIN_FILENO, 0, dispatch_get_main_queue());
    NSMutableData *pending = leftover.length ? [leftover mutableCopy] : [NSMutableData data];
    const BOOL alreadyStopped = [[[NSString alloc] initWithData:pending encoding:NSUTF8StringEncoding] containsString:@"\"stop\":true"];
    dispatch_source_set_event_handler(stdinSource, ^{
        char buffer[256]; ssize_t count = read(STDIN_FILENO, buffer, sizeof(buffer));
        if (count < 0) return;
        if (count == 0) { watch.stopRequested = YES; dispatch_source_cancel(stdinSource); return; }
        [pending appendBytes:buffer length:(NSUInteger)count];
        if (pending.length > 4096) [pending setLength:4096];
        if ([[[NSString alloc] initWithData:pending encoding:NSUTF8StringEncoding] containsString:@"\"stop\":true"]) {
            watch.stopRequested = YES; dispatch_source_cancel(stdinSource);
        }
    });
    dispatch_source_set_cancel_handler(stdinSource, ^{ watch.stopRequested = YES; });
    dispatch_resume(stdinSource);
    if (alreadyStopped) { watch.stopRequested = YES; dispatch_source_cancel(stdinSource); }
    double limit = CFAbsoluteTimeGetCurrent() + 24 * 3600;
    while (!watch.stopRequested && !Cancelled && getppid() == Parent && CFAbsoluteTimeGetCurrent() < limit) {
        [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.05]];
        if (watch.tapTimedOut) {
            watch.tapTimedOut = NO;
            EmitWatchFrame(@{@"event": @"tapDisabled", @"reason": @"timeout"});
        }
        if (watch.fired && !watch.stopRequested) {
            EmitWatchFrame(@{@"event": @"physicalInput", @"source": watch.firedSource ?: @"pointer"});
            watch.lastEmitAt = CFAbsoluteTimeGetCurrent();
            if (watch.continuous) {
                watch.fired = NO;
                watch.firedSource = nil;
            } else {
                watch.stopRequested = YES;
            }
        }
    }
    if (watch.accessLost) {
        EmitWatchFrame(@{@"event": @"unavailable", @"reason": @"native-input-access-lost"});
    }
    dispatch_source_cancel(stdinSource);
    CGEventTapEnable(watch.tap, false);
    CFRunLoopRemoveSource(CFRunLoopGetMain(), watch.source, kCFRunLoopCommonModes);
    CFMachPortInvalidate(watch.tap);
    CFRelease(watch.source); CFRelease(watch.tap); watch.tap = NULL; watch.source = NULL;
    EmitWatchFrame(@{@"event": @"stopped"});
}
// Long-lived history observation: records which application is in front and the
// focused window's title (plus an http(s) document URL when the app exposes one)
// as an interaction timeline. Only accessibility text is read - never
// screenshots or audio - and private-browsing windows are never recorded.
// Notification callbacks only set dirty flags; every accessibility read happens
// on the main pump with a short messaging timeout so a busy app cannot stall
// the watch.
@interface HistoryWatch : NSObject
@property(nonatomic) BOOL stopRequested;
@property(nonatomic) BOOL activationDirty;
@property(nonatomic) BOOL titleDirty;
@property(nonatomic) id activationObserver;
@property(nonatomic) AXObserverRef axObserver;
@property(nonatomic) pid_t observedPid;
@property(nonatomic) NSString *lastBundleId;
@property(nonatomic) NSString *lastTitle;
@property(nonatomic) NSString *lastUrl;
@end
@implementation HistoryWatch
@end
static BOOL HistoryTitleIsPrivate(NSString *title) {
    if (!title.length) return NO;
    NSString *lower = title.lowercaseString;
    static NSArray<NSString *> *markers;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ markers = @[@"private browsing", @"incognito", @"inprivate", @"private window", @"プライベート", @"シークレット"]; });
    for (NSString *marker in markers) if ([lower containsString:marker]) return YES;
    return NO;
}
static void HistoryAxCallback(AXObserverRef observer, AXUIElementRef element, CFStringRef notification, void *context) {
    (void)observer; (void)element; (void)notification;
    HistoryWatch *watch = (__bridge HistoryWatch *)context;
    watch.titleDirty = YES;
}
static NSString *HistoryCopyString(AXUIElementRef element, CFStringRef attribute) {
    CFTypeRef value = NULL;
    if (AXUIElementCopyAttributeValue(element, attribute, &value) != kAXErrorSuccess || !value) return nil;
    NSString *text = [(__bridge id)value isKindOfClass:NSString.class] ? (__bridge NSString *)value : nil;
    CFRelease(value);
    return text;
}
static void HistoryDetach(HistoryWatch *watch) {
    if (watch.axObserver) {
        CFRunLoopSourceRef source = AXObserverGetRunLoopSource(watch.axObserver);
        if (source) CFRunLoopRemoveSource(CFRunLoopGetMain(), source, kCFRunLoopCommonModes);
        CFRelease(watch.axObserver); watch.axObserver = NULL;
    }
    watch.observedPid = 0;
}
static void HistoryAttach(HistoryWatch *watch, NSRunningApplication *app) {
    HistoryDetach(watch);
    if (!app || app.processIdentifier <= 0) return;
    AXUIElementRef target = AXUIElementCreateApplication(app.processIdentifier);
    AXUIElementSetMessagingTimeout(target, 0.2f);
    AXObserverRef observer = NULL;
    if (AXObserverCreate(app.processIdentifier, HistoryAxCallback, &observer) == kAXErrorSuccess && observer) {
        AXError focused = AXObserverAddNotification(observer, target, kAXFocusedWindowChangedNotification, (__bridge void *)watch);
        AXError titled = AXObserverAddNotification(observer, target, kAXTitleChangedNotification, (__bridge void *)watch);
        const BOOL registered = focused == kAXErrorSuccess || focused == kAXErrorNotificationAlreadyRegistered
            || titled == kAXErrorSuccess || titled == kAXErrorNotificationAlreadyRegistered;
        if (registered) {
            CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), kCFRunLoopCommonModes);
            watch.axObserver = observer; watch.observedPid = app.processIdentifier; observer = NULL;
        }
    }
    if (observer) CFRelease(observer);
    CFRelease(target);
    // Read the freshly attached app's window once so the timeline starts now.
    watch.titleDirty = YES;
}
static void HistoryDrain(HistoryWatch *watch) {
    NSRunningApplication *front = NSWorkspace.sharedWorkspace.frontmostApplication;
    if (!front || front.processIdentifier <= 0) return;
    NSString *bundleId = front.bundleIdentifier ?: @"";
    if (watch.activationDirty) {
        watch.activationDirty = NO;
        if (front.processIdentifier != watch.observedPid) HistoryAttach(watch, front);
        NSMutableDictionary *frame = [@{@"event": @"appActivated", @"name": front.localizedName ?: @"Application",
            @"pid": @(front.processIdentifier), @"at": @(NowMs())} mutableCopy];
        if (bundleId.length) frame[@"bundleId"] = bundleId;
        EmitWatchFrame(frame);
        watch.lastBundleId = nil; watch.lastTitle = nil; watch.lastUrl = nil;
    }
    if (!watch.titleDirty) return;
    watch.titleDirty = NO;
    if (!watch.axObserver || watch.observedPid != front.processIdentifier) return;
    AXUIElementRef target = AXUIElementCreateApplication(front.processIdentifier);
    AXUIElementSetMessagingTimeout(target, 0.2f);
    NSString *title = nil, *document = nil;
    CFTypeRef windowValue = NULL;
    if (AXUIElementCopyAttributeValue(target, kAXFocusedWindowAttribute, &windowValue) == kAXErrorSuccess && windowValue) {
        AXUIElementRef window = (AXUIElementRef)(void *)windowValue;
        AXUIElementSetMessagingTimeout(window, 0.2f);
        title = HistoryCopyString(window, kAXTitleAttribute);
        document = HistoryCopyString(window, kAXDocumentAttribute);
        CFRelease(windowValue);
    }
    CFRelease(target);
    // Private browsing is never recorded, at the source.
    if (HistoryTitleIsPrivate(title) || HistoryTitleIsPrivate(document)) {
        watch.lastBundleId = nil; watch.lastTitle = nil; watch.lastUrl = nil; return;
    }
    // Only http(s) document URLs are kept; local file paths never enter the ledger.
    NSString *url = [document hasPrefix:@"http://"] || [document hasPrefix:@"https://"] ? document : nil;
    if (!title.length && !url.length) return;
    const BOOL unchanged = watch.lastBundleId && [watch.lastBundleId isEqualToString:bundleId]
        && ((!watch.lastTitle && !title.length) || [watch.lastTitle isEqualToString:title ?: @""])
        && ((!watch.lastUrl && !url.length) || [watch.lastUrl isEqualToString:url ?: @""]);
    if (unchanged) return;
    watch.lastBundleId = bundleId; watch.lastTitle = title ?: @""; watch.lastUrl = url ?: @"";
    NSMutableDictionary *frame = [@{@"event": @"windowTitle", @"at": @(NowMs())} mutableCopy];
    if (bundleId.length) frame[@"bundleId"] = bundleId;
    if (title.length) frame[@"title"] = title;
    if (url.length) frame[@"url"] = url;
    EmitWatchFrame(frame);
}
static void WatchHistory(NSData *leftover) {
    if (!AXIsProcessTrusted()) {
        EmitWatchFrame(@{@"event": @"unavailable", @"reason": @"macos-accessibility-permission-required"});
        return;
    }
    HistoryWatch *watch = [HistoryWatch new];
    watch.activationObserver = [NSWorkspace.sharedWorkspace.notificationCenter addObserverForName:NSWorkspaceDidActivateApplicationNotification
        object:nil queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *note) { (void)note; watch.activationDirty = YES; }];
    HistoryAttach(watch, NSWorkspace.sharedWorkspace.frontmostApplication);
    // Record the current frontmost app once so the timeline starts from now.
    watch.activationDirty = YES;
    fprintf(stderr, "klaus-history-watch-started\n");
    dispatch_source_t stdinSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_READ, STDIN_FILENO, 0, dispatch_get_main_queue());
    NSMutableData *pending = leftover.length ? [leftover mutableCopy] : [NSMutableData data];
    const BOOL alreadyStopped = [[[NSString alloc] initWithData:pending encoding:NSUTF8StringEncoding] containsString:@"\"stop\":true"];
    dispatch_source_set_event_handler(stdinSource, ^{
        char buffer[256]; ssize_t count = read(STDIN_FILENO, buffer, sizeof(buffer));
        if (count < 0) return;
        if (count == 0) { watch.stopRequested = YES; dispatch_source_cancel(stdinSource); return; }
        [pending appendBytes:buffer length:(NSUInteger)count];
        if (pending.length > 4096) [pending setLength:4096];
        if ([[[NSString alloc] initWithData:pending encoding:NSUTF8StringEncoding] containsString:@"\"stop\":true"]) {
            watch.stopRequested = YES; dispatch_source_cancel(stdinSource);
        }
    });
    dispatch_source_set_cancel_handler(stdinSource, ^{ watch.stopRequested = YES; });
    dispatch_resume(stdinSource);
    if (alreadyStopped) { watch.stopRequested = YES; dispatch_source_cancel(stdinSource); }
    // Notifications only mark dirty; the pump performs every accessibility read
    // until the host stops the watch, the parent dies, or a day has passed.
    double limit = CFAbsoluteTimeGetCurrent() + 24 * 3600;
    while (!watch.stopRequested && !Cancelled && getppid() == Parent && CFAbsoluteTimeGetCurrent() < limit) {
        [NSRunLoop.currentRunLoop runMode:NSDefaultRunLoopMode beforeDate:[NSDate dateWithTimeIntervalSinceNow:0.25]];
        if (watch.activationDirty || watch.titleDirty) HistoryDrain(watch);
    }
    dispatch_source_cancel(stdinSource);
    if (watch.activationObserver) [NSWorkspace.sharedWorkspace.notificationCenter removeObserver:watch.activationObserver];
    watch.activationObserver = nil;
    HistoryDetach(watch);
    EmitWatchFrame(@{@"event": @"stopped"});
}
static NSDictionary *ListApps(void) {
    NSMutableDictionary *apps = [NSMutableDictionary dictionary];
    NSMutableSet *windowOwners = [NSMutableSet set];
    NSArray *infos = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
    for (NSDictionary *info in infos) {
        CGRect frame = WindowServerBounds(info);
        NSNumber *owner = info[(__bridge NSString *)kCGWindowOwnerPID];
        if (owner && [info[(__bridge NSString *)kCGWindowLayer] intValue] == 0 && frame.size.width >= 80 && frame.size.height >= 60) [windowOwners addObject:owner];
    }
    const KlausSkyLightSymbols *sl = ActiveSkyLight();
    NSSet<NSNumber *> *activeSpaces = ActiveSpaceIds(sl);
    if (activeSpaces.count) {
        NSArray *allInfos = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionAll | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
        for (NSDictionary *info in allInfos) {
            NSNumber *owner = info[(__bridge NSString *)kCGWindowOwnerPID];
            if (!owner || [windowOwners containsObject:owner] || [info[(__bridge NSString *)kCGWindowLayer] intValue] != 0) continue;
            CGRect frame = WindowServerBounds(info);
            CGWindowID wid = [info[(__bridge NSString *)kCGWindowNumber] unsignedIntValue];
            if (frame.size.width >= 80 && frame.size.height >= 60 && QueryWindowSpaceState(sl, activeSpaces, wid) == KlausWindowSpaceOther) {
                [windowOwners addObject:owner];
            }
        }
    }
    for (NSRunningApplication *app in NSWorkspace.sharedWorkspace.runningApplications) {
        if (!app.bundleURL || (app.activationPolicy != NSApplicationActivationPolicyRegular && ![windowOwners containsObject:@(app.processIdentifier)])) continue;
        NSMutableDictionary *entry = [Identity(app, app.localizedName ?: app.bundleURL.path) mutableCopy]; entry[@"running"] = @YES; apps[app.bundleURL.path] = entry;
        if (apps.count >= 80) break;
    }
    NSMetadataQuery *query = [NSMetadataQuery new]; query.predicate = [NSPredicate predicateWithFormat:@"kMDItemContentType == %@ AND kMDItemLastUsedDate >= %@", @"com.apple.application-bundle", [NSDate dateWithTimeIntervalSinceNow:-14 * 86400]];
    query.searchScopes = @[NSMetadataQueryLocalComputerScope];
    if ([query startQuery]) {
        @try { WaitUntil(^BOOL { return !query.isGathering; }, 2); }
        @catch (NSException *exception) { if (Cancelled) @throw exception; }
        [query disableUpdates];
        for (NSMetadataItem *item in query.results) {
            if (apps.count >= 80) break; NSString *path = [item valueForAttribute:(__bridge NSString *)kMDItemPath]; if (!path.length || apps[path]) continue;
            id date = [item valueForAttribute:(__bridge NSString *)kMDItemLastUsedDate];
            NSMutableDictionary *entry = [@{@"path": path, @"name": Clean([item valueForAttribute:(__bridge NSString *)kMDItemDisplayName]), @"running": @NO} mutableCopy];
            if ([date isKindOfClass:NSDate.class]) entry[@"lastUsed"] = [[NSISO8601DateFormatter new] stringFromDate:date];
            NSNumber *count = [item valueForAttribute:@"kMDItemUseCount"]; if ([count isKindOfClass:NSNumber.class]) entry[@"useCount"] = count; apps[path] = entry;
        }
        [query stopQuery];
    }
    return @{@"apps": [apps.allValues sortedArrayUsingDescriptors:@[[NSSortDescriptor sortDescriptorWithKey:@"name" ascending:YES selector:@selector(localizedCaseInsensitiveCompare:)]]]};
}
// --- Same-session resident SCStream delta-frame stream (dirty-rect + luma change gated) ---
static NSString *BundleIdForPidLightweight(pid_t pid) {
    if (pid <= 0) return @"";
    char pathBuf[PROC_PIDPATHINFO_MAXSIZE];
    int len = proc_pidpath(pid, pathBuf, sizeof(pathBuf));
    if (len <= 0) return @"";
    NSString *exePath = [[NSString alloc] initWithBytes:pathBuf length:(NSUInteger)len encoding:NSUTF8StringEncoding];
    if (!exePath.length) return @"";
    NSRange appRange = [exePath rangeOfString:@".app/" options:NSBackwardsSearch];
    if (appRange.location == NSNotFound) return @"";
    NSString *plistPath = [[exePath substringToIndex:appRange.location + 4] stringByAppendingPathComponent:@"Contents/Info.plist"];
    NSDictionary *info = [NSDictionary dictionaryWithContentsOfFile:plistPath];
    NSString *bid = [info[@"CFBundleIdentifier"] isKindOfClass:NSString.class] ? info[@"CFBundleIdentifier"] : @"";
    return bid ?: @"";
}

static void ReadHelperMemoryBytes(uint64_t *outRssBytes, uint64_t *outPhysFootprintBytes) {
    uint64_t rss = 0;
    uint64_t phys = 0;
    struct mach_task_basic_info basic;
    mach_msg_type_number_t count = MACH_TASK_BASIC_INFO_COUNT;
    if (task_info(mach_task_self(), MACH_TASK_BASIC_INFO, (task_info_t)&basic, &count) == KERN_SUCCESS) {
        rss = (uint64_t)basic.resident_size;
    }
    task_vm_info_data_t vmInfo;
    mach_msg_type_number_t vmCount = TASK_VM_INFO_COUNT;
    if (task_info(mach_task_self(), TASK_VM_INFO, (task_info_t)&vmInfo, &vmCount) == KERN_SUCCESS) {
        phys = (uint64_t)vmInfo.phys_footprint;
    }
    if (outRssBytes) *outRssBytes = rss;
    if (outPhysFootprintBytes) *outPhysFootprintBytes = phys;
}

static void ReleaseAllMallocZones(void) {
    vm_address_t *zones = NULL;
    unsigned count = 0;
    if (malloc_get_all_zones(mach_task_self(), NULL, &zones, &count) == KERN_SUCCESS && zones) {
        for (unsigned i = 0; i < count; i++) {
            malloc_zone_t *z = (malloc_zone_t *)zones[i];
            if (z) malloc_zone_pressure_relief(z, 0);
        }
    }
    malloc_zone_pressure_relief(NULL, 0);
}

static NSMutableArray<NSValue *> *CollectLivePrivacyRedactionRects(NSSet<NSNumber *> *alreadyExcludedWindowIds) {
    static NSMutableDictionary<NSNumber *, NSString *> *CachedMap = nil;
    static double CachedAt = 0;
    static NSObject *CacheLock = nil;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ CacheLock = [NSObject new]; });
    double nowWall = CFAbsoluteTimeGetCurrent();
    NSArray *liveWindowInfos = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
    NSMutableDictionary<NSNumber *, NSString *> *snapshotMap = [NSMutableDictionary dictionaryWithCapacity:liveWindowInfos.count];
    NSMutableArray *residualInfos = [NSMutableArray arrayWithCapacity:liveWindowInfos.count];
    for (NSDictionary *info in liveWindowInfos) {
        CGWindowID wid = [info[(__bridge NSString *)kCGWindowNumber] unsignedIntValue];
        if (alreadyExcludedWindowIds.count > 0 && wid != kCGNullWindowID && [alreadyExcludedWindowIds containsObject:@(wid)]) {
            continue;
        }
        [residualInfos addObject:info];
        pid_t ownerPid = (pid_t)[info[(__bridge NSString *)kCGWindowOwnerPID] intValue];
        if (ownerPid <= 0 || snapshotMap[@(ownerPid)]) continue;
        NSString *bundleId = nil;
        @synchronized(CacheLock) {
            if (!CachedMap || (nowWall - CachedAt) > 5.0) {
                CachedMap = [NSMutableDictionary dictionary];
                CachedAt = nowWall;
            }
            bundleId = CachedMap[@(ownerPid)];
            if (!bundleId) {
                bundleId = BundleIdForPidLightweight(ownerPid);
                if (CachedMap.count > 128) [CachedMap removeAllObjects];
                CachedMap[@(ownerPid)] = bundleId;
            }
        }
        snapshotMap[@(ownerPid)] = bundleId ?: @"";
    }
    return CollectVisiblePrivacyRedactionRectsFromInfos(residualInfos, snapshotMap, getpid(), HostPid(), NULL);
}

static NSArray<NSValue *> *ParseExtraRedactionRects(id raw) {
    if (![raw isKindOfClass:NSArray.class]) return @[];
    NSMutableArray<NSValue *> *out = [NSMutableArray array];
    for (id item in (NSArray *)raw) {
        if (![item isKindOfClass:NSDictionary.class]) continue;
        NSDictionary *d = (NSDictionary *)item;
        if (![d[@"x"] isKindOfClass:NSNumber.class] || ![d[@"y"] isKindOfClass:NSNumber.class]
            || ![d[@"width"] isKindOfClass:NSNumber.class] || ![d[@"height"] isKindOfClass:NSNumber.class]) continue;
        CGRect r = CGRectMake([d[@"x"] doubleValue], [d[@"y"] doubleValue], [d[@"width"] doubleValue], [d[@"height"] doubleValue]);
        if (!CGRectIsEmpty(r) && r.size.width >= 1.0 && r.size.height >= 1.0) {
            [out addObject:[NSValue valueWithRect:NSRectFromCGRect(r)]];
        }
    }
    return out;
}

// Exactly one pending frame, after the secure-input and redaction gates.
// The host approves its opaque ticket only after checking the foreground policy.
static NSDictionary *PendingScreenVideo;
static NSString *ApprovedVideoTicket;
static pid_t ApprovedVideoPid;
static void ClearScreenVideo(void) {
    @synchronized([SCStream class]) {
        PendingScreenVideo = nil;
        ApprovedVideoTicket = nil;
    }
}

BOOL KlausVideoStillCurrent(NSString *ticket) {
    pid_t pid;
    @synchronized([SCStream class]) {
        if (![ApprovedVideoTicket isEqual:ticket]) return NO;
        pid = ApprovedVideoPid;
    }
    return NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier == pid
        && ![SecureInputStatusEx(NO)[@"active"] boolValue];
}

static NSString *StageScreenVideo(CVPixelBufferRef image, pid_t pid, double captured) {
    NSString *ticket = NSUUID.UUID.UUIDString;
    @synchronized([SCStream class]) {
        PendingScreenVideo = @{@"ticket":ticket, @"image":(__bridge id)image,
                               @"pid":@(pid), @"captured":@(captured)};
    }
    return ticket;
}

CVPixelBufferRef KlausTakeScreenVideo(NSString *ticket) {
    NSDictionary *frame;
    @synchronized([SCStream class]) {
        if (![PendingScreenVideo[@"ticket"] isEqual:ticket]) return NULL;
        frame = PendingScreenVideo;
        PendingScreenVideo = nil;
        ApprovedVideoTicket = ticket;
        ApprovedVideoPid = [frame[@"pid"] intValue];
    }
    NSRunningApplication *effectiveFront = EffectiveForegroundApplication(NULL, NULL);
    pid_t effectiveFrontPid = effectiveFront ? effectiveFront.processIdentifier : 0;
    if (NowMs() - [frame[@"captured"] doubleValue] > 1500 || [SecureInputStatusEx(NO)[@"active"] boolValue]
        || effectiveFrontPid != [frame[@"pid"] intValue]) return NULL;
    return CVPixelBufferRetain((__bridge CVPixelBufferRef)frame[@"image"]);
}

// The encoder accepts the capture surface directly. Only protected frames
// need a private copy. Each interleaved UV pair covers a 2x2 block of luma.
static NSString *StageMaskedVideo(CVPixelBufferRef source, pid_t pid, double captured,
                                  CGRect bounds, NSArray<NSValue *> *rects) {
    const OSType format = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
    if (CVPixelBufferGetPixelFormatType(source) != format || CGRectIsEmpty(bounds)) return nil;
    if (!rects.count) return StageScreenVideo(source, pid, captured);
    size_t width = CVPixelBufferGetWidth(source), height = CVPixelBufferGetHeight(source);
    if ((width | height) & 1) return nil;
    CVPixelBufferRef masked = NULL;
    NSDictionary *attributes = @{(__bridge NSString *)kCVPixelBufferIOSurfacePropertiesKey: @{}};
    if (CVPixelBufferCreate(NULL, width, height, format, (__bridge CFDictionaryRef)attributes, &masked) != kCVReturnSuccess) return nil;
    if (CVPixelBufferLockBaseAddress(source, kCVPixelBufferLock_ReadOnly) != kCVReturnSuccess) {
        CVPixelBufferRelease(masked);
        return nil;
    }
    if (CVPixelBufferLockBaseAddress(masked, 0) != kCVReturnSuccess) {
        CVPixelBufferUnlockBaseAddress(source, kCVPixelBufferLock_ReadOnly);
        CVPixelBufferRelease(masked);
        return nil;
    }
    BOOL valid = YES;
    for (size_t plane = 0; plane < 2; ++plane) {
        size_t rows = height >> plane;
        const uint8_t *src = CVPixelBufferGetBaseAddressOfPlane(source, plane);
        uint8_t *dst = CVPixelBufferGetBaseAddressOfPlane(masked, plane);
        size_t srcStride = CVPixelBufferGetBytesPerRowOfPlane(source, plane);
        size_t dstStride = CVPixelBufferGetBytesPerRowOfPlane(masked, plane);
        if (!src || !dst || srcStride < width || dstStride < width) { valid = NO; break; }
        for (size_t y = 0; y < rows; ++y) memcpy(dst + y * dstStride, src + y * srcStride, width);
        for (NSValue *value in rects) {
            CGRect hit = value.rectValue;
            double sx = width / bounds.size.width, sy = height / bounds.size.height;
            // Round outwards to even pixel boundaries on both planes.
            size_t x0 = 2 * floor(fmax(0, (CGRectGetMinX(hit) - bounds.origin.x) * sx) / 2);
            size_t x1 = 2 * ceil(fmin(width, (CGRectGetMaxX(hit) - bounds.origin.x) * sx) / 2);
            size_t y0 = 2 * floor(fmax(0, (CGRectGetMinY(hit) - bounds.origin.y) * sy) / 2);
            size_t y1 = 2 * ceil(fmin(height, (CGRectGetMaxY(hit) - bounds.origin.y) * sy) / 2);
            if (x0 >= x1 || y0 >= y1) { valid = NO; break; }
            for (size_t y = y0 >> plane; y < (y1 >> plane); ++y) {
                memset(dst + y * dstStride + x0, plane ? 128 : 16, x1 - x0);
            }
        }
    }
    CVPixelBufferUnlockBaseAddress(masked, 0);
    CVPixelBufferUnlockBaseAddress(source, kCVPixelBufferLock_ReadOnly);
    NSString *ticket = valid ? StageScreenVideo(masked, pid, captured) : nil;
    CVPixelBufferRelease(masked);
    return ticket;
}

@interface KlausDeltaFrameStream : NSObject <SCStreamOutput, SCStreamDelegate>
@property(nonatomic) BOOL nativeVideo;
@property(nonatomic, copy) NSString *streamId;
@property(nonatomic) uint32_t displayId;
@property(nonatomic) uint32_t windowId;
@property(nonatomic) CGRect targetBounds;
@property(nonatomic) NSUInteger maxWidth;
@property(nonatomic) NSUInteger maxHeight;
@property(nonatomic) NSUInteger currentCapWidth;
@property(nonatomic) NSUInteger currentCapHeight;
@property(nonatomic) NSInteger activeFps;
@property(nonatomic) double changeThreshold;
@property(nonatomic) double jpegQuality;
@property(nonatomic) BOOL includeImage;
@property(nonatomic) BOOL simulateSecureInput;
@property(nonatomic, copy) NSArray<NSValue *> *extraRedactionRects;
@property(nonatomic) BOOL paused;
@property(nonatomic) BOOL forceNextKeyframe;
@property(nonatomic) BOOL active;
@property(nonatomic) uint64_t seq;
@property(nonatomic) uint64_t dropped;
@property(nonatomic) uint64_t suppressedStatic;
@property(nonatomic) double lastFrameAtMs;
@property(nonatomic) double startedAtMs;
@property(nonatomic) NSData *lastLumaGrid;
@property(nonatomic) SCStream *stream;
@property(nonatomic, strong) SCContentFilter *videoFilter;
@property(nonatomic, copy) NSString *lastExcludedSignature;
@property(nonatomic, copy) NSSet<NSNumber *> *scExcludedPrivacyIds;
@property(nonatomic) double lastFilterCheckAtMs;
@property(nonatomic) BOOL filterRefreshInFlight;
@property(nonatomic) BOOL pendingFilterRefresh;
@property(nonatomic) dispatch_queue_t sampleQueue;
@property(nonatomic) dispatch_queue_t encodeQueue;
@property(nonatomic) dispatch_queue_t filterQueue;
@property(nonatomic) NSError *streamError;
@end

@implementation KlausDeltaFrameStream {
    CVPixelBufferRef _pendingPixels;
    NSArray<NSDictionary *> *_pendingDirtyRects;
    double _pendingAtMs;
    double _pendingLumaDelta;
    BOOL _pendingIsKeyframe;
    BOOL _encodingInFlight;
}

- (instancetype)init {
    self = [super init];
    if (self) {
        _sampleQueue = dispatch_queue_create("com.klaus.computer-use.delta-stream.sample", DISPATCH_QUEUE_SERIAL);
        _encodeQueue = dispatch_queue_create("com.klaus.computer-use.delta-stream.encode", DISPATCH_QUEUE_SERIAL);
        _filterQueue = dispatch_queue_create("com.klaus.computer-use.delta-stream.filter", DISPATCH_QUEUE_SERIAL);
        _maxWidth = 1280;
        _maxHeight = 800;
        _activeFps = 30;
        _changeThreshold = 0.008;
        _jpegQuality = 0.62;
        _includeImage = YES;
    }
    return self;
}

- (void)dealloc {
    @synchronized(self) {
        if (_pendingPixels) { CVPixelBufferRelease(_pendingPixels); _pendingPixels = NULL; }
    }
}

- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
    (void)stream;
    @synchronized(self) {
        self.streamError = error;
        self.active = NO;
    }
}

- (void)drainPendingOnEncodeQueue {
    while (YES) {
        CVPixelBufferRef pixels = NULL;
        NSArray<NSDictionary *> *dirtyRects = nil;
        double capturedAtMs = 0;
        double lumaDelta = 0;
        BOOL isKeyframe = NO;
        NSString *sid = nil;
        uint32_t dispId = 0;
        uint32_t winId = 0;
        CGRect boundsSnap = CGRectZero;
        double quality = 0.62;
        BOOL includeImg = YES;
        BOOL simSecSnap = NO;
        NSArray<NSValue *> *extraRedacts = nil;
        NSSet<NSNumber *> *scExcludedPrivSnap = nil;
        uint64_t nextSeq = 0;
        uint64_t droppedSnap = 0;
        uint64_t suppressedSnap = 0;
        @synchronized(self) {
            if (!self.active || !_pendingPixels) {
                if (_pendingPixels) { CVPixelBufferRelease(_pendingPixels); _pendingPixels = NULL; }
                _pendingDirtyRects = nil;
                _encodingInFlight = NO;
                return;
            }
            pixels = _pendingPixels;
            _pendingPixels = NULL;
            dirtyRects = _pendingDirtyRects ?: @[];
            _pendingDirtyRects = nil;
            capturedAtMs = _pendingAtMs;
            lumaDelta = _pendingLumaDelta;
            isKeyframe = _pendingIsKeyframe;
            sid = self.streamId ?: @"delta";
            dispId = self.displayId;
            winId = self.windowId;
            boundsSnap = self.targetBounds;
            quality = self.jpegQuality;
            includeImg = self.includeImage;
            simSecSnap = self.simulateSecureInput;
            extraRedacts = self.extraRedactionRects ?: @[];
            scExcludedPrivSnap = self.scExcludedPrivacyIds;
            self.seq += 1;
            nextSeq = self.seq;
            self.lastFrameAtMs = capturedAtMs;
            droppedSnap = self.dropped;
            suppressedSnap = self.suppressedStatic;
        }

        @autoreleasepool {
            size_t pw = CVPixelBufferGetWidth(pixels);
            size_t ph = CVPixelBufferGetHeight(pixels);
            NSDictionary *sec = SecureInputStatusEx(NO);
            NSRunningApplication *effectiveFront = EffectiveForegroundApplication(NULL, NULL);
            pid_t foregroundPid = effectiveFront ? effectiveFront.processIdentifier : 0;
            BOOL secProtected = simSecSnap || [sec[@"active"] boolValue];
            BOOL video = self.nativeVideo;
            NSString *ticket = nil;
            if (video) ClearScreenVideo();
            NSUInteger redactedCount = 0;
            NSData *jpeg = nil;

            if (secProtected) {
                // Secure input active: never read or emit unredacted pixels.
                redactedCount = 1;
                CVPixelBufferRelease(pixels);
            } else {
                if ((video || includeImg) && pw > 0 && ph > 0) {
                    NSMutableArray<NSValue *> *redacts = CollectLivePrivacyRedactionRects(scExcludedPrivSnap);
                    if (extraRedacts.count > 0) [redacts addObjectsFromArray:extraRedacts];
                    NSMutableArray<NSValue *> *hitting = nil;
                    if (redacts.count > 0 && !CGRectIsEmpty(boundsSnap)) {
                        for (NSValue *val in redacts) {
                            CGRect hit = CGRectIntersection(NSRectToCGRect(val.rectValue), boundsSnap);
                            if (!CGRectIsEmpty(hit)) {
                                if (!hitting) hitting = [NSMutableArray array];
                                [hitting addObject:[NSValue valueWithRect:NSRectFromCGRect(hit)]];
                            }
                        }
                    }
                    if (video) {
                        ticket = StageMaskedVideo(pixels, foregroundPid, capturedAtMs, boundsSnap, hitting);
                        redactedCount = hitting.count;
                    } else if (CVPixelBufferLockBaseAddress(pixels, kCVPixelBufferLock_ReadOnly) == kCVReturnSuccess) {
                        const uint8_t *base = (const uint8_t *)CVPixelBufferGetBaseAddress(pixels);
                        size_t bpr = CVPixelBufferGetBytesPerRow(pixels);
                        size_t totalBytes = bpr * ph;
                        if (base && bpr >= pw * 4 && totalBytes > 0) {
                            CGColorSpaceRef cs = CGColorSpaceCreateDeviceRGB();
                            CGBitmapInfo bi = (CGBitmapInfo)(kCGImageAlphaPremultipliedFirst | kCGBitmapByteOrder32Little);
                            if (hitting.count > 0) {
                                // Use an anonymous mmap buffer for in-place BGRA redaction and munmap immediately
                                // so dirty pages return directly to the kernel (zero retained malloc RSS).
                                uint8_t *scratch = (uint8_t *)mmap(NULL, totalBytes, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON, -1, 0);
                                if (scratch != MAP_FAILED) {
                                    memcpy(scratch, base, totalBytes);
                                    double scaleX = (double)pw / boundsSnap.size.width;
                                    double scaleY = (double)ph / boundsSnap.size.height;
                                    const uint32_t redactBgra = 0xFF12141Au; // BGRA for (0.07, 0.08, 0.10, 1.0)
                                    for (NSValue *val in hitting) {
                                        CGRect hit = NSRectToCGRect(val.rectValue);
                                        NSInteger x0 = (NSInteger)floor((hit.origin.x - boundsSnap.origin.x) * scaleX);
                                        NSInteger y0 = (NSInteger)floor((hit.origin.y - boundsSnap.origin.y) * scaleY);
                                        NSInteger x1 = (NSInteger)ceil(((hit.origin.x + hit.size.width) - boundsSnap.origin.x) * scaleX);
                                        NSInteger y1 = (NSInteger)ceil(((hit.origin.y + hit.size.height) - boundsSnap.origin.y) * scaleY);
                                        if (x0 < 0) x0 = 0;
                                        if (y0 < 0) y0 = 0;
                                        if (x1 > (NSInteger)pw) x1 = (NSInteger)pw;
                                        if (y1 > (NSInteger)ph) y1 = (NSInteger)ph;
                                        if (x1 > x0 && y1 > y0) {
                                            for (NSInteger row = y0; row < y1; row++) {
                                                uint32_t *rowPtr = (uint32_t *)(scratch + (size_t)row * bpr);
                                                for (NSInteger col = x0; col < x1; col++) {
                                                    rowPtr[col] = redactBgra;
                                                }
                                            }
                                            redactedCount += 1;
                                        }
                                    }
                                    CGDataProviderRef dp = CGDataProviderCreateWithData(NULL, scratch, totalBytes, NULL);
                                    if (dp) {
                                        CGImageRef img = CGImageCreate(pw, ph, 8, 32, bpr, cs, bi, dp, NULL, false, kCGRenderingIntentDefault);
                                        if (img) {
                                            jpeg = EncodeJpegFastImageIO(img, quality);
                                            CGImageRelease(img);
                                        }
                                        CGDataProviderRelease(dp);
                                    }
                                    munmap(scratch, totalBytes);
                                }
                            } else {
                                CGDataProviderRef dp = CGDataProviderCreateWithData(NULL, base, totalBytes, NULL);
                                if (dp) {
                                    CGImageRef img = CGImageCreate(pw, ph, 8, 32, bpr, cs, bi, dp, NULL, false, kCGRenderingIntentDefault);
                                    if (img) {
                                        jpeg = EncodeJpegFastImageIO(img, quality);
                                        CGImageRelease(img);
                                    }
                                    CGDataProviderRelease(dp);
                                }
                            }
                            CGColorSpaceRelease(cs);
                        }
                        CVPixelBufferUnlockBaseAddress(pixels, kCVPixelBufferLock_ReadOnly);
                    }
                }
                CVPixelBufferRelease(pixels);
            }

            double emitMs = NowMs();
            double latencyMs = fmax(0.0, emitMs - capturedAtMs);
            NSMutableDictionary *payload = [NSMutableDictionary dictionaryWithDictionary:@{
                @"event": @"deltaFrame",
                @"streamId": sid,
                @"seq": @(nextSeq),
                @"isKeyframe": isKeyframe ? @YES : @NO,
                @"atMs": @(emitMs),
                @"capturedAtMs": @(capturedAtMs),
                @"captureLatencyMs": @(round(latencyMs * 100.0) / 100.0),
                @"width": @((NSInteger)pw),
                @"height": @((NSInteger)ph),
                @"displayId": @(dispId),
                @"windowId": @(winId),
                @"foregroundPid": @(foregroundPid),
                @"dropped": @(droppedSnap),
                @"suppressedStatic": @(suppressedSnap),
                @"lumaDelta": @(round(lumaDelta * 10000.0) / 10000.0),
                @"dirtyRects": secProtected ? @[] : dirtyRects,
                @"secureInputProtected": secProtected ? @YES : @NO,
                @"redactedCount": @(redactedCount),
                @"mimeType": @"image/jpeg",
                @"imageBytes": @(jpeg ? (NSInteger)jpeg.length : 0),
            }];
            if (ticket) payload[@"videoTicket"] = ticket;
            if (!secProtected && includeImg && jpeg.length > 0) {
                payload[@"imageBase64"] = [jpeg base64EncodedStringWithOptions:0];
            }
            WriteFramedJson(payload);
        }
    }
}

- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)buffer ofType:(SCStreamOutputType)type {
    (void)stream;
    if (type != SCStreamOutputTypeScreen || !CMSampleBufferIsValid(buffer)) return;
    CVPixelBufferRef pixels = CMSampleBufferGetImageBuffer(buffer);
    if (!pixels) return;
    NSArray *attachments = (__bridge NSArray *)CMSampleBufferGetSampleAttachmentsArray(buffer, false);
    NSDictionary *att = attachments.count ? attachments[0] : nil;
    if (att && [att[SCStreamFrameInfoStatus] integerValue] != SCFrameStatusComplete) return;

    double capturedAtMs = NowMs();
    BOOL activeSnap = NO;
    BOOL pausedSnap = NO;
    BOOL simSecSnap = NO;
    double thresholdSnap = 0.008;
    BOOL forceKey = NO;
    NSData *prevLuma = nil;
    @synchronized(self) {
        activeSnap = self.active;
        pausedSnap = self.paused;
        simSecSnap = self.simulateSecureInput;
        thresholdSnap = self.changeThreshold;
        forceKey = (self.seq == 0 && !_encodingInFlight && !_pendingPixels) || self.forceNextKeyframe;
        prevLuma = self.lastLumaGrid;
    }
    if (!activeSnap || pausedSnap) return;

    // Periodically refresh SCContentFilter on live display streams when excluded host
    // overlays or privacy-protected windows appear/disappear (MC-03).
    BOOL shouldCheckFilter = NO;
    @synchronized(self) {
        if (self.windowId == 0 && (capturedAtMs - self.lastFilterCheckAtMs) >= 500.0) {
            self.lastFilterCheckAtMs = capturedAtMs;
            shouldCheckFilter = YES;
        }
    }
    if (shouldCheckFilter) {
        [self scheduleContentFilterRefresh];
    }

    NSDictionary *secPre = SecureInputStatusEx(NO);
    BOOL secProtected = simSecSnap || [secPre[@"active"] boolValue];

    // Extract ScreenCaptureKit dirty rects when provided by WindowServer.
    NSMutableArray<NSDictionary *> *dirtyList = [NSMutableArray array];
    double dirtyArea = 0.0;
    if (!secProtected) {
        NSArray *rawDirty = att ? att[SCStreamFrameInfoDirtyRects] : nil;
        if ([rawDirty isKindOfClass:NSArray.class]) {
            for (id entry in rawDirty) {
                if (![entry isKindOfClass:NSDictionary.class]) continue;
                CGRect r = CGRectZero;
                if (CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)entry, &r) && !CGRectIsEmpty(r)) {
                    dirtyArea += r.size.width * r.size.height;
                    if (dirtyList.count < 16) {
                        [dirtyList addObject:@{
                            @"x": @(round(r.origin.x)),
                            @"y": @(round(r.origin.y)),
                            @"width": @(round(r.size.width)),
                            @"height": @(round(r.size.height)),
                        }];
                    }
                }
            }
        }
    }

    NSData *luma = secProtected ? nil : ComputeLumaGrid(pixels);
    double lumaDelta = secProtected ? 0.0 : (prevLuma ? LumaGridDiffRatio(prevLuma, luma) : 1.0);
    BOOL hasDirtyRect = !secProtected && dirtyList.count > 0 && dirtyArea >= 16.0;
    BOOL changed = forceKey || (!secProtected && ((lumaDelta >= thresholdSnap) || (hasDirtyRect && lumaDelta >= (thresholdSnap * 0.25))));
    if (!changed) {
        @synchronized(self) {
            self.suppressedStatic += 1;
        }
        return;
    }

    BOOL needDispatch = NO;
    @synchronized(self) {
        if (!self.active || self.paused) return;
        if (!secProtected) self.lastLumaGrid = luma;
        self.forceNextKeyframe = NO;
        CVPixelBufferRetain(pixels);
        if (_pendingPixels) {
            CVPixelBufferRelease(_pendingPixels);
            self.dropped += 1;
        }
        _pendingPixels = pixels;
        _pendingDirtyRects = [dirtyList copy];
        _pendingAtMs = capturedAtMs;
        _pendingLumaDelta = lumaDelta;
        _pendingIsKeyframe = forceKey;
        if (!_encodingInFlight) {
            _encodingInFlight = YES;
            needDispatch = YES;
        }
    }
    if (needDispatch) {
        __weak KlausDeltaFrameStream *weakSelf = self;
        dispatch_async(self.encodeQueue, ^{
            [weakSelf drainPendingOnEncodeQueue];
        });
    }
}

- (SCShareableContent *)fetchShareableContent {
    __block SCShareableContent *content = nil;
    __block BOOL done = NO;
    [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:YES completionHandler:^(SCShareableContent *value, NSError *error) {
        (void)error;
        content = value;
        done = YES;
    }];
    double limit = CFAbsoluteTimeGetCurrent() + 2.5;
    while (!done && CFAbsoluteTimeGetCurrent() < limit) {
        struct timespec ts = {0, 2000000};
        nanosleep(&ts, NULL);
    }
    return content;
}

- (SCContentFilter *)buildFilterFromContent:(SCShareableContent *)content
                                  displayId:(uint32_t)requestedDisplayId
                                   windowId:(uint32_t)requestedWindowId
                                outDisplayId:(uint32_t *)outDisplayId
                                 outWindowId:(uint32_t *)outWindowId
                                   outWidth:(NSUInteger *)outW
                                  outHeight:(NSUInteger *)outH
                                  outBounds:(CGRect *)outBounds
                         outExcludedSignature:(NSString * __autoreleasing *)outExcludedSig
                        outExcludedPrivacyIds:(NSSet<NSNumber *> * __autoreleasing *)outExcludedPrivIds {
    if (!content) return nil;
    if (outExcludedSig) *outExcludedSig = nil;
    if (outExcludedPrivIds) *outExcludedPrivIds = nil;
    if (requestedWindowId > 0) {
        for (SCWindow *w in content.windows) {
            if (w.windowID == requestedWindowId && !CGRectIsEmpty(w.frame)) {
                if (ShouldExcludeSCWindow(w, YES, CopyExcludedWindowIds(), NULL)) return nil;
                if (outDisplayId) *outDisplayId = 0;
                if (outWindowId) *outWindowId = w.windowID;
                if (outBounds) *outBounds = w.frame;
                NSUInteger srcW = (NSUInteger)fmax(64.0, llround(w.frame.size.width));
                NSUInteger srcH = (NSUInteger)fmax(64.0, llround(w.frame.size.height));
                double scale = fmin(1.0, fmin((double)self.maxWidth / (double)srcW, (double)self.maxHeight / (double)srcH));
                if (outW) *outW = MAX((NSUInteger)64, ((NSUInteger)llround(srcW * scale)) & ~(NSUInteger)1);
                if (outH) *outH = MAX((NSUInteger)64, ((NSUInteger)llround(srcH * scale)) & ~(NSUInteger)1);
                return [[SCContentFilter alloc] initWithDesktopIndependentWindow:w];
            }
        }
        return nil;
    }
    SCDisplay *target = nil;
    CGDirectDisplayID mainId = CGMainDisplayID();
    for (SCDisplay *d in content.displays) {
        if (requestedDisplayId > 0 && d.displayID == requestedDisplayId) { target = d; break; }
        if (requestedDisplayId == 0 && d.displayID == mainId) { target = d; }
    }
    if (!target) target = content.displays.firstObject;
    if (!target) return nil;
    NSMutableArray<SCWindow *> *excluded = [NSMutableArray array];
    NSMutableSet<NSNumber *> *privIds = [NSMutableSet set];
    NSSet<NSNumber *> *explicitExcludedIds = CopyExcludedWindowIds();
    for (SCWindow *w in content.windows) {
        BOOL isPriv = NO;
        if (ShouldExcludeSCWindow(w, YES, explicitExcludedIds, &isPriv)) {
            [excluded addObject:w];
            if (isPriv && w.windowID != kCGNullWindowID) {
                [privIds addObject:@(w.windowID)];
            }
        }
    }
    // Return candidate exclusion metadata without mutating live stream state until
    // startCaptureWithCompletionHandler: or updateContentFilter: succeeds.
    if (outExcludedSig) *outExcludedSig = SortedWindowIdSignature(excluded);
    if (outExcludedPrivIds) *outExcludedPrivIds = [privIds copy];
    if (outDisplayId) *outDisplayId = target.displayID;
    if (outWindowId) *outWindowId = 0;
    if (outBounds) *outBounds = target.frame;
    NSUInteger srcW = (NSUInteger)fmax(64.0, llround(target.frame.size.width));
    NSUInteger srcH = (NSUInteger)fmax(64.0, llround(target.frame.size.height));
    double scale = fmin(1.0, fmin((double)self.maxWidth / (double)srcW, (double)self.maxHeight / (double)srcH));
    if (outW) *outW = MAX((NSUInteger)64, ((NSUInteger)llround(srcW * scale)) & ~(NSUInteger)1);
    if (outH) *outH = MAX((NSUInteger)64, ((NSUInteger)llround(srcH * scale)) & ~(NSUInteger)1);
    return LiveDisplayFilter(target, content, excluded);
}

- (void)scheduleContentFilterRefresh {
    BOOL dispatchNow = NO;
    @synchronized(self) {
        if (!self.active || !self.stream || self.windowId != 0) return;
        if (self.filterRefreshInFlight) {
            self.pendingFilterRefresh = YES;
            return;
        }
        self.filterRefreshInFlight = YES;
        dispatchNow = YES;
    }
    if (dispatchNow) {
        __weak KlausDeltaFrameStream *weakSelf = self;
        dispatch_async(self.filterQueue, ^{
            [weakSelf refreshContentFilterOnFilterQueue];
        });
    }
}

- (void)refreshContentFilterOnFilterQueue {
    SCStream *liveStream = nil;
    uint32_t dispId = 0;
    uint32_t winId = 0;
    NSString *prevSig = @"";
    @synchronized(self) {
        if (!self.active || !self.stream || self.windowId != 0) {
            self.pendingFilterRefresh = NO;
            self.filterRefreshInFlight = NO;
            return;
        }
        liveStream = self.stream;
        dispId = self.displayId;
        winId = self.windowId;
        prevSig = self.lastExcludedSignature ?: @"";
    }
    @try {
        SCShareableContent *content = [self fetchShareableContent];
        if (!content) return;
        SCDisplay *target = nil;
        for (SCDisplay *d in content.displays) {
            if (d.displayID == dispId) { target = d; break; }
        }
        if (!target) target = content.displays.firstObject;
        if (!target) return;
        NSSet<NSNumber *> *explicitIds = CopyExcludedWindowIds();
        NSMutableArray<SCWindow *> *excluded = [NSMutableArray array];
        NSMutableSet<NSNumber *> *nextPrivIds = [NSMutableSet set];
        for (SCWindow *w in content.windows) {
            BOOL isPriv = NO;
            if (ShouldExcludeSCWindow(w, YES, explicitIds, &isPriv)) {
                [excluded addObject:w];
                if (isPriv && w.windowID != kCGNullWindowID) {
                    [nextPrivIds addObject:@(w.windowID)];
                }
            }
        }
        NSString *nextSig = SortedWindowIdSignature(excluded);
        if ([nextSig isEqualToString:prevSig]) return;
        SCContentFilter *filter = LiveDisplayFilter(target, content, excluded);
        __block BOOL updated = NO;
        __block NSError *updateErr = nil;
        [liveStream updateContentFilter:filter completionHandler:^(NSError *error) {
            updateErr = error;
            updated = YES;
        }];
        double limit = CFAbsoluteTimeGetCurrent() + 0.8;
        while (!updated && CFAbsoluteTimeGetCurrent() < limit) {
            struct timespec ts = {0, 2000000};
            nanosleep(&ts, NULL);
        }
        // Only commit the new excluded signature & privacy ID set when updateContentFilter
        // actually succeeded; on failure or timeout keep the prior signature so the next cycle retries (D1-FIX-05).
        if (updated && updateErr == nil) {
            @synchronized(self) {
                if (self.stream == liveStream && self.windowId == winId) {
                    self.lastExcludedSignature = nextSig;
                    if (self.nativeVideo) self.videoFilter = filter;
                    self.scExcludedPrivacyIds = [nextPrivIds copy];
                }
            }
        }
    } @finally {
        BOOL rerun = NO;
        @synchronized(self) {
            if (self.pendingFilterRefresh && self.active && self.stream && self.windowId == 0) {
                self.pendingFilterRefresh = NO;
                rerun = YES;
            } else {
                self.pendingFilterRefresh = NO;
                self.filterRefreshInFlight = NO;
            }
        }
        if (rerun) {
            __weak KlausDeltaFrameStream *weakSelf = self;
            dispatch_async(self.filterQueue, ^{
                [weakSelf refreshContentFilterOnFilterQueue];
            });
        }
    }
}

- (NSDictionary *)stopSynchronously {
    SCStream *toStop = nil;
    uint64_t finalSeq = 0;
    uint64_t finalDropped = 0;
    uint64_t finalSuppressed = 0;
    NSString *sid = nil;
    @synchronized(self) {
        self.active = NO;
        self.paused = NO;
        self.simulateSecureInput = NO;
        self.extraRedactionRects = @[];
        self.pendingFilterRefresh = NO;
        self.scExcludedPrivacyIds = nil;
        self.videoFilter = nil;
        toStop = self.stream;
        self.stream = nil;
        if (_pendingPixels) { CVPixelBufferRelease(_pendingPixels); _pendingPixels = NULL; }
        _pendingDirtyRects = nil;
        self.lastLumaGrid = nil;
        self.streamError = nil;
        finalSeq = self.seq;
        finalDropped = self.dropped;
        finalSuppressed = self.suppressedStatic;
        sid = self.streamId ?: @"";
    }
    if (toStop) {
        [toStop removeStreamOutput:self type:SCStreamOutputTypeScreen error:nil];
        __block BOOL stopped = NO;
        [toStop stopCaptureWithCompletionHandler:^(NSError *error) { (void)error; stopped = YES; }];
        double limit = CFAbsoluteTimeGetCurrent() + 0.5;
        while (!stopped && CFAbsoluteTimeGetCurrent() < limit) {
            struct timespec ts = {0, 3000000};
            nanosleep(&ts, NULL);
        }
        toStop = nil;
    }
    // Wait for any in-flight sample/encode blocks to drain and release staging pages.
    dispatch_sync(self.sampleQueue, ^{});
    dispatch_sync(self.encodeQueue, ^{});
    if (self.nativeVideo) ClearScreenVideo();
    @autoreleasepool {
        @synchronized(self) {
            if (_pendingPixels) { CVPixelBufferRelease(_pendingPixels); _pendingPixels = NULL; }
            _pendingDirtyRects = nil;
            self.lastLumaGrid = nil;
        }
    }
    ReleaseAllMallocZones();
    struct timespec settleTs = {0, 20000000};
    nanosleep(&settleTs, NULL);
    ReleaseAllMallocZones();
    uint64_t rssBytes = 0, physBytes = 0;
    ReadHelperMemoryBytes(&rssBytes, &physBytes);
    return @{
        @"stopped": @YES,
        @"streamId": sid,
        @"seq": @(finalSeq),
        @"dropped": @(finalDropped),
        @"suppressedStatic": @(finalSuppressed),
        @"rssBytes": @(rssBytes),
        @"physFootprintBytes": @(physBytes),
    };
}

- (NSDictionary *)statusSnapshot {
    @synchronized(self) {
        return @{
            @"active": self.active ? @YES : @NO,
            @"paused": self.paused ? @YES : @NO,
            @"streamId": self.streamId ?: @"",
            @"displayId": @(self.displayId),
            @"windowId": @(self.windowId),
            @"captureWidth": @(self.currentCapWidth),
            @"captureHeight": @(self.currentCapHeight),
            @"seq": @(self.seq),
            @"dropped": @(self.dropped),
            @"suppressedStatic": @(self.suppressedStatic),
            @"activeFps": @(self.activeFps),
            @"changeThreshold": @(self.changeThreshold),
            @"lastFrameAtMs": @(self.lastFrameAtMs),
            @"startedAtMs": @(self.startedAtMs),
        };
    }
}

- (NSDictionary *)startWithArgs:(NSDictionary *)args {
    [self stopSynchronously];
    if (!CGPreflightScreenCaptureAccess()) Fail(@"Screen Recording permission is required for delta frame streaming");
    NSString *sid = Text(args[@"streamId"]);
    if (!sid.length) sid = [[NSUUID UUID] UUIDString];
    uint32_t reqDisp = [args[@"displayId"] isKindOfClass:NSNumber.class] ? [args[@"displayId"] unsignedIntValue] : 0;
    uint32_t reqWin = [args[@"windowId"] isKindOfClass:NSNumber.class] ? [args[@"windowId"] unsignedIntValue] : 0;
    NSUInteger maxW = [args[@"maxWidth"] isKindOfClass:NSNumber.class] ? (NSUInteger)Numeric(args[@"maxWidth"], 160, 3840) : 1280;
    NSUInteger maxH = [args[@"maxHeight"] isKindOfClass:NSNumber.class] ? (NSUInteger)Numeric(args[@"maxHeight"], 120, 2160) : 800;
    NSInteger fps = [args[@"activeFps"] isKindOfClass:NSNumber.class] ? (NSInteger)Numeric(args[@"activeFps"], 1, 60) : 30;
    double threshold = [args[@"changeThreshold"] isKindOfClass:NSNumber.class] ? Numeric(args[@"changeThreshold"], 0.0, 1.0) : 0.008;
    double quality = [args[@"jpegQuality"] isKindOfClass:NSNumber.class] ? Numeric(args[@"jpegQuality"], 0.2, 0.95) : 0.62;
    BOOL includeImg = !([args[@"includeImage"] isKindOfClass:NSNumber.class] && ![args[@"includeImage"] boolValue]);
    BOOL simSec = [args[@"simulateSecureInput"] isKindOfClass:NSNumber.class] && [args[@"simulateSecureInput"] boolValue];
    NSArray<NSValue *> *extraRedacts = ParseExtraRedactionRects(args[@"redactRects"]);

    @synchronized(self) {
        self.maxWidth = maxW;
        self.maxHeight = maxH;
    }
    SCShareableContent *content = [self fetchShareableContent];
    uint32_t resolvedDisp = 0, resolvedWin = 0;
    NSUInteger capW = 640, capH = 400;
    CGRect bounds = CGRectZero;
    NSString *candidateSig = nil;
    NSSet<NSNumber *> *candidatePrivIds = nil;
    SCContentFilter *filter = [self buildFilterFromContent:content displayId:reqDisp windowId:reqWin outDisplayId:&resolvedDisp outWindowId:&resolvedWin outWidth:&capW outHeight:&capH outBounds:&bounds outExcludedSignature:&candidateSig outExcludedPrivacyIds:&candidatePrivIds];
    if (!filter) Fail(reqWin > 0 ? @"Target window is not available for delta frame stream" : @"No active display is available for delta frame stream");

    SCStreamConfiguration *cfg = [SCStreamConfiguration new];
    cfg.width = capW;
    cfg.height = capH;
    BOOL nativeVideo = [args[@"nativeVideo"] isEqual:@YES];
    cfg.pixelFormat = nativeVideo ? kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange : kCVPixelFormatType_32BGRA;
    cfg.showsCursor = NO;
    cfg.queueDepth = 2;
    cfg.minimumFrameInterval = CMTimeMake(1, (int32_t)fps);
    cfg.capturesAudio = NO;

    SCStream *stream = [[SCStream alloc] initWithFilter:filter configuration:cfg delegate:self];
    NSError *outputError = nil;
    if (![stream addStreamOutput:self type:SCStreamOutputTypeScreen sampleHandlerQueue:self.sampleQueue error:&outputError]) {
        Fail(outputError.localizedDescription ?: @"Failed to attach delta frame stream output");
    }

    @synchronized(self) {
        self.streamId = sid;
        self.displayId = resolvedDisp;
        self.windowId = resolvedWin;
        self.targetBounds = bounds;
        self.currentCapWidth = capW;
        self.currentCapHeight = capH;
        self.activeFps = fps;
        self.changeThreshold = threshold;
        self.jpegQuality = quality;
        self.nativeVideo = nativeVideo;
        self.includeImage = includeImg && !self.nativeVideo;
        self.simulateSecureInput = simSec;
        self.extraRedactionRects = extraRedacts;
        self.paused = NO;
        self.forceNextKeyframe = YES;
        self.seq = 0;
        self.dropped = 0;
        self.suppressedStatic = 0;
        self.lastFrameAtMs = 0;
        self.startedAtMs = NowMs();
        self.lastLumaGrid = nil;
        self.streamError = nil;
        self.lastExcludedSignature = candidateSig;
        self.scExcludedPrivacyIds = candidatePrivIds;
        self.lastFilterCheckAtMs = NowMs();
        self.stream = stream;
        self.videoFilter = nativeVideo ? filter : nil;
        self.active = YES;
    }

    __block BOOL started = NO;
    __block NSError *startError = nil;
    [stream startCaptureWithCompletionHandler:^(NSError *error) {
        startError = error;
        started = YES;
    }];
    double limit = CFAbsoluteTimeGetCurrent() + 2.5;
    while (!started && CFAbsoluteTimeGetCurrent() < limit) {
        struct timespec ts = {0, 2000000};
        nanosleep(&ts, NULL);
    }
    if (!started || startError) {
        [self stopSynchronously];
        Fail(startError.localizedDescription ?: @"Failed to start delta frame SCStream");
    }
    return [self statusSnapshot];
}

// A static display can stop producing complete samples. Ask for one fresh
// surface using the live filter, then run the normal sample and privacy gates.
- (void)requestStillVideoSample:(SCStream *)stream API_AVAILABLE(macos(14.0)) {
    SCContentFilter *filter;
    SCStreamConfiguration *config = [SCStreamConfiguration new];
    @synchronized(self) {
        filter = self.videoFilter;
        if (!filter || !self.active || self.paused || self.stream != stream) return;
        config.width = self.currentCapWidth;
        config.height = self.currentCapHeight;
    }
    config.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
    config.showsCursor = NO;
    config.capturesAudio = NO;
    if ([SecureInputStatusEx(NO)[@"active"] boolValue]) return;
    pid_t owner = NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier;
    double start = NowMs();
    [SCScreenshotManager captureSampleBufferWithFilter:filter configuration:config
        completionHandler:^(CMSampleBufferRef buffer, NSError *error) {
            if (!buffer || error) return;
            CFRetain(buffer);
            dispatch_async(self.sampleQueue, ^{
                BOOL current;
                @synchronized(self) {
                    current = self.active && !self.paused && self.forceNextKeyframe
                        && self.stream == stream && self.videoFilter == filter;
                }
                if (current && NowMs() - start < 500 && owner == NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier) {
                    [self stream:stream didOutputSampleBuffer:buffer ofType:SCStreamOutputTypeScreen];
                }
                CFRelease(buffer);
            });
        }];
}

- (NSDictionary *)updateWithArgs:(NSDictionary *)args {
    SCStream *liveStream = nil;
    BOOL retarget = ([args[@"displayId"] isKindOfClass:NSNumber.class] || [args[@"windowId"] isKindOfClass:NSNumber.class]);
    BOOL updateFps = [args[@"activeFps"] isKindOfClass:NSNumber.class];
    @synchronized(self) {
        if (!self.active || !self.stream) Fail(@"Delta frame stream is not active");
        liveStream = self.stream;
        if ([args[@"paused"] isKindOfClass:NSNumber.class]) {
            self.paused = [args[@"paused"] boolValue];
        }
        if ([args[@"forceKeyframe"] isKindOfClass:NSNumber.class] && [args[@"forceKeyframe"] boolValue]) {
            self.forceNextKeyframe = YES;
        }
        if ([args[@"changeThreshold"] isKindOfClass:NSNumber.class]) {
            self.changeThreshold = Numeric(args[@"changeThreshold"], 0.0, 1.0);
        }
        if ([args[@"simulateSecureInput"] isKindOfClass:NSNumber.class]) {
            self.simulateSecureInput = [args[@"simulateSecureInput"] boolValue];
            self.forceNextKeyframe = YES;
        }
        if (args[@"redactRects"] != nil) {
            self.extraRedactionRects = ParseExtraRedactionRects(args[@"redactRects"]);
            self.forceNextKeyframe = YES;
        }
        if (updateFps) {
            self.activeFps = (NSInteger)Numeric(args[@"activeFps"], 1, 60);
        }
    }
    if (!retarget && !updateFps && !args[@"paused"] && [args[@"forceKeyframe"] isEqual:@YES] && self.nativeVideo) {
        if (@available(macOS 14.0, *)) [self requestStillVideoSample:liveStream];
    }
    if (retarget || updateFps) {
        uint32_t reqDisp = [args[@"displayId"] isKindOfClass:NSNumber.class] ? [args[@"displayId"] unsignedIntValue] : self.displayId;
        uint32_t reqWin = [args[@"windowId"] isKindOfClass:NSNumber.class] ? [args[@"windowId"] unsignedIntValue] : 0;
        if (retarget && !(reqDisp == self.displayId && reqWin == self.windowId)) {
            SCShareableContent *content = [self fetchShareableContent];
            uint32_t resolvedDisp = 0, resolvedWin = 0;
            NSUInteger capW = 640, capH = 400;
            CGRect bounds = CGRectZero;
            NSString *candidateSig = nil;
            NSSet<NSNumber *> *candidatePrivIds = nil;
            SCContentFilter *filter = [self buildFilterFromContent:content displayId:reqDisp windowId:reqWin outDisplayId:&resolvedDisp outWindowId:&resolvedWin outWidth:&capW outHeight:&capH outBounds:&bounds outExcludedSignature:&candidateSig outExcludedPrivacyIds:&candidatePrivIds];
            if (!filter) Fail(@"Retarget destination is unavailable for delta frame stream");
            // Serialize retarget updateContentFilter on self.filterQueue so it never races with
            // background refreshContentFilterOnFilterQueue (D1-FIX-07).
            __block NSError *filterErr = nil;
            __block BOOL filterTimedOut = NO;
            dispatch_sync(self.filterQueue, ^{
                __block BOOL filterDone = NO;
                [liveStream updateContentFilter:filter completionHandler:^(NSError *error) { filterErr = error; filterDone = YES; }];
                double limit = CFAbsoluteTimeGetCurrent() + 1.5;
                while (!filterDone && CFAbsoluteTimeGetCurrent() < limit) {
                    struct timespec ts = {0, 2000000};
                    nanosleep(&ts, NULL);
                }
                if (!filterDone) filterTimedOut = YES;
            });
            if (filterErr) Fail(filterErr.localizedDescription ?: @"Failed to update delta stream filter");
            if (filterTimedOut) Fail(@"Timed out updating delta stream filter");
            @synchronized(self) {
                self.displayId = resolvedDisp;
                self.windowId = resolvedWin;
                self.targetBounds = bounds;
                self.currentCapWidth = capW;
                self.currentCapHeight = capH;
                self.lastExcludedSignature = candidateSig;
                if (self.nativeVideo) self.videoFilter = filter;
                self.scExcludedPrivacyIds = candidatePrivIds;
                self.lastFilterCheckAtMs = NowMs();
                self.lastLumaGrid = nil;
                self.forceNextKeyframe = YES;
            }
            SCStreamConfiguration *cfg = [SCStreamConfiguration new];
            cfg.width = capW;
            cfg.height = capH;
            cfg.pixelFormat = self.nativeVideo ? kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange : kCVPixelFormatType_32BGRA;
            cfg.showsCursor = NO;
            cfg.queueDepth = 2;
            cfg.minimumFrameInterval = CMTimeMake(1, (int32_t)self.activeFps);
            cfg.capturesAudio = NO;
            __block BOOL cfgDone = NO;
            [liveStream updateConfiguration:cfg completionHandler:^(NSError *error) { (void)error; cfgDone = YES; }];
            double cfgLimit = CFAbsoluteTimeGetCurrent() + 1.0;
            while (!cfgDone && CFAbsoluteTimeGetCurrent() < cfgLimit) {
                struct timespec ts = {0, 2000000};
                nanosleep(&ts, NULL);
            }
        } else if (updateFps) {
            NSUInteger preservedW = self.currentCapWidth > 0 ? self.currentCapWidth : self.maxWidth;
            NSUInteger preservedH = self.currentCapHeight > 0 ? self.currentCapHeight : self.maxHeight;
            SCStreamConfiguration *cfg = [SCStreamConfiguration new];
            cfg.width = preservedW;
            cfg.height = preservedH;
            cfg.pixelFormat = self.nativeVideo ? kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange : kCVPixelFormatType_32BGRA;
            cfg.showsCursor = NO;
            cfg.queueDepth = 2;
            cfg.minimumFrameInterval = CMTimeMake(1, (int32_t)self.activeFps);
            cfg.capturesAudio = NO;
            __block BOOL cfgDone = NO;
            [liveStream updateConfiguration:cfg completionHandler:^(NSError *error) { (void)error; cfgDone = YES; }];
            double cfgLimit = CFAbsoluteTimeGetCurrent() + 1.0;
            while (!cfgDone && CFAbsoluteTimeGetCurrent() < cfgLimit) {
                struct timespec ts = {0, 2000000};
                nanosleep(&ts, NULL);
            }
        }
    }
    return [self statusSnapshot];
}
@end

static KlausDeltaFrameStream *ActiveDeltaFrameStream = nil;

static NSDictionary *SetExcludedWindowIdsRpc(NSDictionary *args) {
    id rawIds = args[@"windowIds"];
    NSMutableSet<NSNumber *> *next = [NSMutableSet set];
    if ([rawIds isKindOfClass:NSArray.class]) {
        for (id entry in (NSArray *)rawIds) {
            if ([entry isKindOfClass:NSNumber.class]) {
                uint32_t wid = [entry unsignedIntValue];
                if (wid > 0) [next addObject:@(wid)];
            }
        }
    }
    @synchronized(ExcludedWindowIdsLock()) {
        [ExcludedWindowIdsStore() setSet:next];
    }
    if (ActiveDeltaFrameStream) {
        [ActiveDeltaFrameStream scheduleContentFilterRefresh];
    }
    return @{@"count": @(next.count), @"hostPid": @(HostPid())};
}

static NSDictionary *StartDeltaFrameStreamRpc(NSDictionary *args) {
    if (!ActiveDeltaFrameStream) ActiveDeltaFrameStream = [KlausDeltaFrameStream new];
    return [ActiveDeltaFrameStream startWithArgs:args];
}
static NSDictionary *UpdateDeltaFrameStreamRpc(NSDictionary *args) {
    if (!ActiveDeltaFrameStream) Fail(@"Delta frame stream is not active");
    return [ActiveDeltaFrameStream updateWithArgs:args];
}
static NSDictionary *StopDeltaFrameStreamRpc(void) {
    if (!ActiveDeltaFrameStream) {
        uint64_t rssBytes = 0, physBytes = 0;
        ReadHelperMemoryBytes(&rssBytes, &physBytes);
        return @{@"stopped": @YES, @"seq": @0, @"dropped": @0, @"suppressedStatic": @0, @"rssBytes": @(rssBytes), @"physFootprintBytes": @(physBytes)};
    }
    NSDictionary *res = nil;
    @autoreleasepool {
        res = [ActiveDeltaFrameStream stopSynchronously];
        ActiveDeltaFrameStream = nil;
    }
    ReleaseAllMallocZones();
    uint64_t rssBytes = 0, physBytes = 0;
    ReadHelperMemoryBytes(&rssBytes, &physBytes);
    NSMutableDictionary *out = [res mutableCopy];
    out[@"rssBytes"] = @(rssBytes);
    out[@"physFootprintBytes"] = @(physBytes);
    return out;
}
static NSDictionary *DeltaFrameStreamStatusRpc(void) {
    uint64_t rssBytes = 0, physBytes = 0;
    ReadHelperMemoryBytes(&rssBytes, &physBytes);
    static double lastSampleTime = 0;
    static uint64_t lastSampleCount = 0;
    double now = NowMs();
    uint64_t count = __atomic_load_n(&ResidentSampleCount, __ATOMIC_RELAXED);
    double fps = lastSampleTime && now > lastSampleTime ? 1000.0 * (count - lastSampleCount) / (now - lastSampleTime) : 0;
    lastSampleTime = now;
    lastSampleCount = count;
    NSUInteger active = ResidentPool.active ? 1 : 0;
    for (ResidentDisplayStream *entry in DisplayPool.streams.allValues) if (entry.active) active++;
    if (!ActiveDeltaFrameStream) {
        return @{@"activeResidentStreams": @(active), @"captureFps": @(fps), @"residentSamples": @(count), @"active": @NO, @"paused": @NO, @"streamId": @"", @"displayId": @0, @"windowId": @0, @"seq": @0, @"dropped": @0, @"suppressedStatic": @0, @"activeFps": @0, @"changeThreshold": @0.0, @"lastFrameAtMs": @0, @"rssBytes": @(rssBytes), @"physFootprintBytes": @(physBytes)};
    }
    NSMutableDictionary *snap = [[ActiveDeltaFrameStream statusSnapshot] mutableCopy];
    snap[@"activeResidentStreams"] = @(active);
    snap[@"captureFps"] = @(fps);
    snap[@"residentSamples"] = @(count);
    snap[@"rssBytes"] = @(rssBytes);
    snap[@"physFootprintBytes"] = @(physBytes);
    return snap;
}

// --- Standalone lightweight hotkey daemon over authenticated private Unix domain socket ---
static BOOL ConstantTimeStringEquals(NSString *a, NSString *b) {
    if (!a || !b) return NO;
    NSData *da = [a dataUsingEncoding:NSUTF8StringEncoding];
    NSData *db = [b dataUsingEncoding:NSUTF8StringEncoding];
    if (!da || !db || da.length == 0 || da.length != db.length) return NO;
    const uint8_t *pa = da.bytes;
    const uint8_t *pb = db.bytes;
    uint8_t diff = 0;
    for (NSUInteger i = 0; i < da.length; i++) diff |= (pa[i] ^ pb[i]);
    return diff == 0;
}

static BOOL WriteFdJsonLine(int fd, NSDictionary *payload) {
    if (fd < 0 || !payload) return NO;
    NSData *json = [NSJSONSerialization dataWithJSONObject:payload options:0 error:nil];
    if (!json) return NO;
    NSMutableData *buf = [NSMutableData dataWithCapacity:json.length + 1];
    [buf appendData:json];
    const unsigned char nl = '\n';
    [buf appendBytes:&nl length:1];
    const unsigned char *p = buf.bytes;
    NSUInteger offset = 0;
    while (offset < buf.length) {
        ssize_t n = write(fd, p + offset, buf.length - offset);
        if (n <= 0) return NO;
        offset += (NSUInteger)n;
    }
    return YES;
}

static BOOL WriteAtomicJsonFile(NSString *path, NSDictionary *payload) {
    if (!path.length || !payload) return NO;
    NSData *data = [NSJSONSerialization dataWithJSONObject:payload options:NSJSONWritingPrettyPrinted error:nil];
    if (!data) return NO;
    NSString *dir = [path stringByDeletingLastPathComponent];
    if (dir.length) {
        [[NSFileManager defaultManager] createDirectoryAtPath:dir withIntermediateDirectories:YES attributes:@{NSFilePosixPermissions: @(0700)} error:nil];
        chmod(dir.fileSystemRepresentation, 0700);
    }
    int fd = -1;
    NSString *tmp = nil;
    for (int attempt = 0; attempt < 16; attempt++) {
        uint64_t r1 = ((uint64_t)arc4random() << 32) | (uint64_t)arc4random();
        tmp = [NSString stringWithFormat:@"%@.%d.%016llx.tmp", path, (int)getpid(), (unsigned long long)r1];
        fd = open(tmp.fileSystemRepresentation, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
        if (fd >= 0) break;
        if (errno != EEXIST) return NO;
    }
    if (fd < 0 || !tmp.length) return NO;
    const unsigned char *bytes = data.bytes;
    NSUInteger offset = 0;
    BOOL writeOk = YES;
    while (offset < data.length) {
        ssize_t n = write(fd, bytes + offset, data.length - offset);
        if (n <= 0) {
            if (n < 0 && errno == EINTR) continue;
            writeOk = NO;
            break;
        }
        offset += (NSUInteger)n;
    }
    if (writeOk) (void)fsync(fd);
    close(fd);
    if (!writeOk) {
        unlink(tmp.fileSystemRepresentation);
        return NO;
    }
    if (rename(tmp.fileSystemRepresentation, path.fileSystemRepresentation) != 0) {
        unlink(tmp.fileSystemRepresentation);
        return NO;
    }
    return YES;
}

typedef struct {
    CGKeyCode keyCode;
    CGEventFlags cgMods;
    UInt32 carbonMods;
    int notifyWriteFd;
    CFMachPortRef tap;
    CFRunLoopRef runLoop;
    BOOL active;
    BOOL consuming;
    BOOL ready;
    _Atomic int shouldConsume;
    _Atomic int suppressed;
    pthread_mutex_t lock;
    pthread_cond_t cond;
} HotkeyDaemonTapContext;

static BOOL ParseHotkeySpec(NSString *spec, CGKeyCode *outKeyCode, CGEventFlags *outCgMods, UInt32 *outCarbonMods) {
    NSString *trimmed = [spec stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (!trimmed.length) trimmed = @"Alt+Space";
    NSArray<NSString *> *parts = [trimmed componentsSeparatedByString:@"+"];
    CGEventFlags cgMods = 0;
    UInt32 carbonMods = 0;
    NSNumber *keyNum = nil;
    NSDictionary *keyMap = Keys();
    for (NSString *rawPart in parts) {
        NSString *tok = [[rawPart stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]] lowercaseString];
        if (!tok.length) continue;
        CGEventFlags mod = Modifier(tok);
        if (mod != 0) {
            cgMods |= mod;
            if (mod & kCGEventFlagMaskCommand) carbonMods |= cmdKey;
            if (mod & kCGEventFlagMaskAlternate) carbonMods |= optionKey;
            if (mod & kCGEventFlagMaskControl) carbonMods |= controlKey;
            if (mod & kCGEventFlagMaskShift) carbonMods |= shiftKey;
            continue;
        }
        NSNumber *mapped = keyMap[tok];
        if (mapped) keyNum = mapped;
    }
    if (!keyNum) return NO;
    if (outKeyCode) *outKeyCode = (CGKeyCode)[keyNum unsignedShortValue];
    if (outCgMods) *outCgMods = cgMods;
    if (outCarbonMods) *outCarbonMods = carbonMods;
    return YES;
}

static CGEventRef HotkeyDaemonEventTapCallback(CGEventTapProxy proxy, CGEventType type, CGEventRef event, void *refcon) {
    (void)proxy;
    HotkeyDaemonTapContext *ctx = (HotkeyDaemonTapContext *)refcon;
    if (!ctx) return event;
    if (type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput) {
        if (ctx->tap) CGEventTapEnable(ctx->tap, true);
        return event;
    }
    if (type == kCGEventKeyDown && event) {
        if (atomic_load(&ctx->suppressed) != 0) {
            return event;
        }
        if (CGEventGetIntegerValueField(event, kCGKeyboardEventAutorepeat) == 0) {
            CGKeyCode code = (CGKeyCode)CGEventGetIntegerValueField(event, kCGKeyboardEventKeycode);
            CGEventFlags mask = kCGEventFlagMaskCommand | kCGEventFlagMaskAlternate | kCGEventFlagMaskControl | kCGEventFlagMaskShift;
            CGEventFlags flags = CGEventGetFlags(event) & mask;
            if (code == ctx->keyCode && flags == (ctx->cgMods & mask)) {
                BOOL canConsume = ctx->consuming
                    && (atomic_load(&ctx->shouldConsume) != 0)
                    && !IsSecureEventInputEnabled();
                unsigned char sig = canConsume ? 2 : 1;
                (void)write(ctx->notifyWriteFd, &sig, 1);
                if (canConsume) {
                    return NULL;
                }
            }
        }
    }
    return event;
}

static void *HotkeyDaemonTapThread(void *arg) {
    HotkeyDaemonTapContext *ctx = (HotkeyDaemonTapContext *)arg;
    @autoreleasepool {
        CGEventMask mask = CGEventMaskBit(kCGEventKeyDown);
        BOOL consuming = YES;
        CFMachPortRef tap = CGEventTapCreate(
            kCGHIDEventTap,
            kCGHeadInsertEventTap,
            kCGEventTapOptionDefault,
            mask,
            HotkeyDaemonEventTapCallback,
            ctx
        );
        if (!tap) {
            tap = CGEventTapCreate(
                kCGSessionEventTap,
                kCGHeadInsertEventTap,
                kCGEventTapOptionDefault,
                mask,
                HotkeyDaemonEventTapCallback,
                ctx
            );
        }
        if (!tap) {
            consuming = NO;
            tap = CGEventTapCreate(
                kCGSessionEventTap,
                kCGHeadInsertEventTap,
                kCGEventTapOptionListenOnly,
                mask,
                HotkeyDaemonEventTapCallback,
                ctx
            );
        }
        if (!tap) {
            pthread_mutex_lock(&ctx->lock);
            ctx->active = NO;
            ctx->consuming = NO;
            ctx->ready = YES;
            pthread_cond_signal(&ctx->cond);
            pthread_mutex_unlock(&ctx->lock);
            return NULL;
        }
        CFRunLoopSourceRef src = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0);
        CFRunLoopRef rl = CFRunLoopGetCurrent();
        CFRunLoopAddSource(rl, src, kCFRunLoopCommonModes);
        CGEventTapEnable(tap, true);

        pthread_mutex_lock(&ctx->lock);
        ctx->tap = tap;
        ctx->runLoop = rl;
        ctx->active = YES;
        ctx->consuming = consuming;
        ctx->ready = YES;
        pthread_cond_signal(&ctx->cond);
        pthread_mutex_unlock(&ctx->lock);

        CFRunLoopRun();

        CFRunLoopRemoveSource(rl, src, kCFRunLoopCommonModes);
        CFRelease(src);
        CFMachPortInvalidate(tap);
        CFRelease(tap);
        pthread_mutex_lock(&ctx->lock);
        ctx->tap = NULL;
        ctx->runLoop = NULL;
        ctx->active = NO;
        ctx->consuming = NO;
        pthread_mutex_unlock(&ctx->lock);
    }
    return NULL;
}

static OSStatus HotkeyDaemonCarbonCallback(EventHandlerCallRef nextHandler, EventRef event, void *userData) {
    (void)nextHandler;
    (void)event;
    int *writeFdPtr = (int *)userData;
    if (writeFdPtr && *writeFdPtr >= 0) {
        unsigned char sig = 1;
        (void)write(*writeFdPtr, &sig, 1);
    }
    return noErr;
}

// The daemon stays small between wakes. Only the short-lived panel process
// loads AppKit. It owns no microphone, screen capture, or text input lease.
static int RunColdPanel(BOOL chinese) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
    }
    NSDictionary *panel = KlausOverlayHandleRpc(@"overlayCompanionIsland", @{
        @"visible": @YES, @"form": @"collapsed", @"phase": @"thinking", @"animate": @YES, @"starting": @YES,
        @"label": chinese ? @"正在启动…" : @"Starting…", @"language": chinese ? @"zh" : @"en",
    });
    if (![panel[@"visible"] boolValue]) return 1;
    [CATransaction flush];
    CFAbsoluteTime deadline = CFAbsoluteTimeGetCurrent() + 15;
    while (!Cancelled && getppid() == Parent && CFAbsoluteTimeGetCurrent() < deadline) {
        @autoreleasepool {
            NSEvent *event = [NSApp nextEventMatchingMask:NSEventMaskAny untilDate:[NSDate dateWithTimeIntervalSinceNow:.03]
                inMode:NSDefaultRunLoopMode dequeue:YES];
            if (event) [NSApp sendEvent:event];
        }
    }
    KlausOverlayShutdown();
    return 0;
}

static NSTask *LaunchBackgroundTask(NSString *path, NSArray<NSString *> *arguments) {
    NSTask *task = [NSTask new];
    task.executableURL = [NSURL fileURLWithPath:path];
    task.arguments = arguments;
    task.standardInput = task.standardOutput = task.standardError = NSFileHandle.fileHandleWithNullDevice;
    NSError *error = nil;
    return [task launchAndReturnError:&error] ? task : nil;
}

static int RunHotkeyDaemon(int argc, const char *argv[]) {
    NSString *hostExecutable = nil;
    BOOL chinese = NO;
    NSString *socketPath = nil;
    NSString *tokenFile = nil;
    NSString *stateDir = nil;
    NSString *hotkeyLabel = @"Alt+Space";
    for (int i = 2; i < argc; i++) {
        if (strcmp(argv[i], "--socket") == 0 && i + 1 < argc) socketPath = [NSString stringWithUTF8String:argv[++i]];
        else if (strcmp(argv[i], "--token-file") == 0 && i + 1 < argc) tokenFile = [NSString stringWithUTF8String:argv[++i]];
        else if (strcmp(argv[i], "--state-dir") == 0 && i + 1 < argc) stateDir = [NSString stringWithUTF8String:argv[++i]];
        else if (strcmp(argv[i], "--hotkey") == 0 && i + 1 < argc) hotkeyLabel = [NSString stringWithUTF8String:argv[++i]];
        else if (strcmp(argv[i], "--host-executable") == 0 && i + 1 < argc) hostExecutable = [NSString stringWithUTF8String:argv[++i]];
        else if (strcmp(argv[i], "--language") == 0 && i + 1 < argc) chinese = strcmp(argv[++i], "zh") == 0;
    }
    if (hostExecutable && (!hostExecutable.isAbsolutePath || ![NSFileManager.defaultManager isExecutableFileAtPath:hostExecutable])) return 2;
    if (!socketPath.length || strlen(socketPath.fileSystemRepresentation) >= sizeof(((struct sockaddr_un *)0)->sun_path)) {
        fprintf(stderr, "hotkey-daemon: invalid or missing --socket path\n");
        return 2;
    }
    NSString *expectedToken = nil;
    if (tokenFile.length) {
        NSString *raw = [NSString stringWithContentsOfFile:tokenFile encoding:NSUTF8StringEncoding error:nil];
        expectedToken = [raw stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    } else {
        const char *envTok = getenv("KLAUS_HOTKEY_DAEMON_TOKEN");
        if (envTok && envTok[0]) expectedToken = [NSString stringWithUTF8String:envTok];
    }
    if (expectedToken.length < 16) {
        fprintf(stderr, "hotkey-daemon: auth token must be >= 16 characters\n");
        return 2;
    }
    NSString *socketDir = [socketPath stringByDeletingLastPathComponent];
    if (!socketDir.length) {
        fprintf(stderr, "hotkey-daemon: invalid socket parent directory\n");
        return 2;
    }
    [[NSFileManager defaultManager] createDirectoryAtPath:socketDir withIntermediateDirectories:YES attributes:@{NSFilePosixPermissions: @(0700)} error:nil];
    struct stat sockDirSt;
    if (lstat(socketDir.fileSystemRepresentation, &sockDirSt) != 0 || !S_ISDIR(sockDirSt.st_mode) || sockDirSt.st_uid != geteuid()) {
        fprintf(stderr, "hotkey-daemon: socket parent directory must be a directory owned by current UID\n");
        return 2;
    }
    if ((sockDirSt.st_mode & 0777) != 0700) {
        if (chmod(socketDir.fileSystemRepresentation, 0700) != 0) {
            fprintf(stderr, "hotkey-daemon: failed to tighten socket parent directory permissions to 0700\n");
            return 2;
        }
    }
    if (!stateDir.length) stateDir = socketDir;
    [[NSFileManager defaultManager] createDirectoryAtPath:stateDir withIntermediateDirectories:YES attributes:@{NSFilePosixPermissions: @(0700)} error:nil];
    struct stat stateDirSt;
    if (lstat(stateDir.fileSystemRepresentation, &stateDirSt) != 0 || !S_ISDIR(stateDirSt.st_mode) || stateDirSt.st_uid != geteuid()) {
        fprintf(stderr, "hotkey-daemon: --state-dir must be a non-symlink directory owned by current UID\n");
        return 2;
    }
    if ((stateDirSt.st_mode & 0777) != 0700) {
        if (chmod(stateDir.fileSystemRepresentation, 0700) != 0) {
            fprintf(stderr, "hotkey-daemon: failed to tighten --state-dir permissions to 0700\n");
            return 2;
        }
    }

    struct stat existingSockSt;
    if (lstat(socketPath.fileSystemRepresentation, &existingSockSt) == 0) {
        if (S_ISLNK(existingSockSt.st_mode) || !S_ISSOCK(existingSockSt.st_mode)) {
            fprintf(stderr, "hotkey-daemon: refusing to unlink non-socket or symlink at --socket path\n");
            return 3;
        }
        unlink(socketPath.fileSystemRepresentation);
    }
    int listenFd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (listenFd < 0) {
        fprintf(stderr, "hotkey-daemon: socket() failed: %d\n", errno);
        return 3;
    }
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    strncpy(addr.sun_path, socketPath.fileSystemRepresentation, sizeof(addr.sun_path) - 1);
    mode_t prevMask = umask(0077);
    int bindRes = bind(listenFd, (struct sockaddr *)&addr, sizeof(addr));
    umask(prevMask);
    if (bindRes != 0) {
        fprintf(stderr, "hotkey-daemon: bind() failed: %d\n", errno);
        close(listenFd);
        return 3;
    }
    chmod(socketPath.fileSystemRepresentation, 0600);
    if (listen(listenFd, 8) != 0) {
        fprintf(stderr, "hotkey-daemon: listen() failed: %d\n", errno);
        close(listenFd);
        unlink(socketPath.fileSystemRepresentation);
        return 3;
    }

    // 0x1006304b8: distinguish registration from an active consuming tap on a dedicated
    // CFRunLoop thread; fall back to Carbon RegisterEventHotKey on the main RunLoop so
    // it still registers without Accessibility permission, or degrade gracefully.
    int wakeupPipe[2] = {-1, -1};
    if (pipe(wakeupPipe) == 0) {
        fcntl(wakeupPipe[0], F_SETFL, O_NONBLOCK);
        fcntl(wakeupPipe[1], F_SETFL, O_NONBLOCK);
    }
    CGKeyCode parsedKeyCode = 49; // space
    CGEventFlags parsedCgMods = kCGEventFlagMaskAlternate;
    UInt32 parsedCarbonMods = optionKey;
    BOOL validHotkeySpec = ParseHotkeySpec(hotkeyLabel, &parsedKeyCode, &parsedCgMods, &parsedCarbonMods);
    BOOL listenerActive = NO;
    BOOL listenerConsuming = NO;
    NSString *listenerBackend = @"degraded";
    NSString *listenerDegradedReason = @"";

    HotkeyDaemonTapContext tapCtx;
    memset(&tapCtx, 0, sizeof(tapCtx));
    tapCtx.keyCode = parsedKeyCode;
    tapCtx.cgMods = parsedCgMods;
    tapCtx.carbonMods = parsedCarbonMods;
    tapCtx.notifyWriteFd = wakeupPipe[1];
    atomic_store(&tapCtx.shouldConsume, hostExecutable != nil ? 1 : 0);
    atomic_store(&tapCtx.suppressed, 0);
    pthread_mutex_init(&tapCtx.lock, NULL);
    pthread_cond_init(&tapCtx.cond, NULL);
    pthread_t tapThread;
    BOOL tapThreadSpawned = NO;
    EventHotKeyRef carbonHotKeyRef = NULL;
    EventHandlerRef carbonHandlerRef = NULL;
    int carbonWriteFd = wakeupPipe[1];

    if (!validHotkeySpec) {
        listenerDegradedReason = @"invalid_hotkey_spec";
    } else if (wakeupPipe[0] >= 0 && wakeupPipe[1] >= 0) {
        if (pthread_create(&tapThread, NULL, HotkeyDaemonTapThread, &tapCtx) == 0) {
            tapThreadSpawned = YES;
            pthread_mutex_lock(&tapCtx.lock);
            struct timespec ts;
            clock_gettime(CLOCK_REALTIME, &ts);
            ts.tv_sec += 1;
            while (!tapCtx.ready) {
                if (pthread_cond_timedwait(&tapCtx.cond, &tapCtx.lock, &ts) == ETIMEDOUT) break;
            }
            listenerActive = tapCtx.active;
            listenerConsuming = tapCtx.consuming;
            pthread_mutex_unlock(&tapCtx.lock);
            if (listenerActive) {
                listenerBackend = listenerConsuming ? @"cgEventTapActive" : @"cgEventTap";
            } else {
                pthread_join(tapThread, NULL);
                tapThreadSpawned = NO;
            }
        }
        if (!listenerActive) {
            EventTypeSpec spec;
            spec.eventClass = kEventClassKeyboard;
            spec.eventKind = kEventHotKeyPressed;
            OSStatus hs = InstallEventHandler(
                GetEventDispatcherTarget(),
                HotkeyDaemonCarbonCallback,
                1,
                &spec,
                &carbonWriteFd,
                &carbonHandlerRef
            );
            EventHotKeyID hkId;
            hkId.signature = 'KLHD';
            hkId.id = 1;
            OSStatus rs = (hs == noErr)
                ? RegisterEventHotKey((UInt32)parsedKeyCode, parsedCarbonMods, hkId, GetEventDispatcherTarget(), 0, &carbonHotKeyRef)
                : hs;
            if (hs == noErr && rs == noErr && carbonHotKeyRef != NULL) {
                listenerActive = YES;
                listenerBackend = @"carbon";
            } else {
                if (carbonHandlerRef) { RemoveEventHandler(carbonHandlerRef); carbonHandlerRef = NULL; }
                listenerActive = NO;
                listenerBackend = @"degraded";
                listenerDegradedReason = @"os_hotkey_registration_failed";
            }
        }
    } else {
        listenerDegradedReason = @"wakeup_pipe_failed";
    }

    double startedAtMs = NowMs();
    NSString *stateFile = [stateDir stringByAppendingPathComponent:@"daemon-state.json"];
    NSString *wakeupFile = [stateDir stringByAppendingPathComponent:@"wakeup-intent.json"];
    NSMutableArray<NSDictionary *> *pendingWakeups = [NSMutableArray array];
    __block NSTask *coldPanel = nil;
    __block NSTask *launchingHost = nil;
    __block double wakeDeadline = 0;
    void (^finishWake)(void) = ^{
        if (coldPanel.running) [coldPanel terminate];
        coldPanel = nil;
        launchingHost = nil;
        wakeDeadline = 0;
    };
    __block int hostFd = -1;
    NSMutableData *hostBuf = [NSMutableData data];
    __block BOOL hostAttached = NO;
    __block BOOL hostAuthenticated = NO;
    __block uint64_t rejectedAuthCount = 0;
    __block uint64_t hostCrashRecoveries = 0;
    // 0x1006304b8: a registered accelerator is not evidence of consumption.
    // Only signal 2 from the active tap counts as a swallowed key-down.
    __block uint64_t osHotkeyCount = 0;
    __block uint64_t consumedHotkeyCount = 0;
    double lastStateWriteMs = 0;

    HotkeyDaemonTapContext *tapCtxPtr = &tapCtx;
    void (^syncConsumeEligibility)(void) = ^{
        BOOL eligible = ((hostAttached && hostFd >= 0) || hostExecutable != nil);
        atomic_store(&tapCtxPtr->shouldConsume, eligible ? 1 : 0);
    };

    void (^persistState)(void) = ^{
        BOOL secActive = IsSecureEventInputEnabled() ? YES : NO;
        BOOL supActive = atomic_load(&tapCtxPtr->suppressed) != 0;
        WriteAtomicJsonFile(stateFile, @{
            @"pid": @(getpid()),
            @"uid": @((NSUInteger)geteuid()),
            @"socketPath": socketPath,
            @"hotkey": hotkeyLabel,
            @"startedAtMs": @(startedAtMs),
            @"lastHeartbeatAtMs": @(NowMs()),
            @"hostAttached": hostAttached ? @YES : @NO,
            @"secureInputActive": secActive ? @YES : @NO,
            @"listenerActive": listenerActive ? @YES : @NO,
            @"listenerConsuming": listenerConsuming ? @YES : @NO,
            @"listenerSuppressed": supActive ? @YES : @NO,
            @"listenerBackend": listenerBackend,
            @"listenerDegradedReason": listenerDegradedReason,
            @"osHotkeyCount": @(osHotkeyCount),
            @"consumedHotkeyCount": @(consumedHotkeyCount),
            @"pendingWakeups": @(pendingWakeups.count),
            @"panelPid": @(coldPanel.processIdentifier),
            @"launchPid": @(launchingHost.processIdentifier),
            @"rejectedAuthCount": @(rejectedAuthCount),
            @"hostCrashRecoveries": @(hostCrashRecoveries),
        });
    };
    syncConsumeEligibility();
    persistState();
    lastStateWriteMs = NowMs();

    NSDictionary *(^dispatchHotkeyTrigger)(NSString *, BOOL, BOOL) = ^NSDictionary *(NSString *hk, BOOL forceSec, BOOL wasConsumed) {
        BOOL secActive = forceSec || (IsSecureEventInputEnabled() ? YES : NO);
        if (secActive) {
            return @{@"delivered": @NO, @"degraded": @YES, @"reason": @"secure_input_active"};
        }
        if (hostAttached && hostFd >= 0) {
            NSDictionary *evt = @{
                @"event": @"hotkeyTriggered",
                @"hotkey": hk,
                @"atMs": @(NowMs()),
                @"coldStart": @NO,
                @"consumed": wasConsumed ? @YES : @NO,
                @"consumedHotkeyCount": @(consumedHotkeyCount),
            };
            WriteFdJsonLine(hostFd, evt);
            return @{@"delivered": @YES, @"degraded": @NO, @"consumed": wasConsumed ? @YES : @NO};
        }
        if (hostExecutable) {
            if (wakeDeadline > NowMs()) return @{@"delivered": @NO, @"coalesced": @YES};
            // Both paths are fixed at startup. Socket requests cannot supply an
            // executable, a command line, a script, or an environment override.
            coldPanel = LaunchBackgroundTask(NSProcessInfo.processInfo.arguments.firstObject,
                @[@"--cold-panel", chinese ? @"zh" : @"en"]);
            launchingHost = LaunchBackgroundTask(hostExecutable, @[@"--background"]);
            if (!launchingHost) {
                finishWake();
                return @{@"delivered": @NO, @"degraded": @YES, @"reason": @"host_launch_failed"};
            }
            wakeDeadline = NowMs() + 15000;
        }
        NSDictionary *intent = @{
            @"hotkey": hk,
            @"atMs": @(NowMs()),
            @"coldStart": @YES,
            @"consumed": wasConsumed ? @YES : @NO,
            @"consumedHotkeyCount": @(consumedHotkeyCount),
            @"daemonPid": @(getpid()),
        };
        if (pendingWakeups.count < 16) [pendingWakeups addObject:intent];
        WriteAtomicJsonFile(wakeupFile, intent);
        persistState();
        return @{@"delivered": @NO, @"degraded": @NO, @"queuedForColdStart": @YES, @"wakeupIntentPath": wakeupFile};
    };

    const unsigned char nlByte = '\n';
    NSData *nlData = [NSData dataWithBytes:&nlByte length:1];
    BOOL shouldExit = NO;

    while (!Cancelled && !shouldExit) {
        @autoreleasepool {
            if (wakeDeadline && NowMs() >= wakeDeadline) {
                finishWake();
                [pendingWakeups removeAllObjects];
                unlink(wakeupFile.fileSystemRepresentation);
                persistState();
            }
            if (carbonHotKeyRef != NULL) {
                CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.002, true);
            }
            fd_set rfds;
            FD_ZERO(&rfds);
            FD_SET(listenFd, &rfds);
            int maxFd = listenFd;
            if (wakeupPipe[0] >= 0) {
                FD_SET(wakeupPipe[0], &rfds);
                if (wakeupPipe[0] > maxFd) maxFd = wakeupPipe[0];
            }
            if (hostFd >= 0) {
                FD_SET(hostFd, &rfds);
                if (hostFd > maxFd) maxFd = hostFd;
            }
            struct timeval tv;
            tv.tv_sec = 0;
            tv.tv_usec = carbonHotKeyRef != NULL ? 50000 : 200000;
            int ready = select(maxFd + 1, &rfds, NULL, NULL, &tv);
            if (ready < 0) {
                if (errno == EINTR) continue;
                break;
            }
            double nowMs = NowMs();
            if (nowMs - lastStateWriteMs >= 1000.0) {
                persistState();
                lastStateWriteMs = nowMs;
            }
            if (ready == 0) continue;

            if (wakeupPipe[0] >= 0 && FD_ISSET(wakeupPipe[0], &rfds)) {
                unsigned char drain[64];
                ssize_t nread = read(wakeupPipe[0], drain, sizeof(drain));
                if (nread > 0) {
                    osHotkeyCount += (uint64_t)nread;
                    BOOL anyConsumed = NO;
                    for (ssize_t k = 0; k < nread; k++) {
                        if (drain[k] == 2) {
                            anyConsumed = YES;
                            consumedHotkeyCount++;
                        }
                    }
                    persistState();
                    (void)dispatchHotkeyTrigger(hotkeyLabel, NO, anyConsumed);
                }
            }

            if (FD_ISSET(listenFd, &rfds)) {
                int clientFd = accept(listenFd, NULL, NULL);
                if (clientFd >= 0) {
                    uid_t peerUid = (uid_t)-1;
                    gid_t peerGid = (gid_t)-1;
                    if (getpeereid(clientFd, &peerUid, &peerGid) != 0 || peerUid != geteuid()) {
                        rejectedAuthCount += 1;
                        WriteFdJsonLine(clientFd, @{@"ok": @NO, @"error": @"Peer UID mismatch"});
                        close(clientFd);
                    } else {
                        // Read initial auth frame (up to 1s timeout) on newly accepted connection.
                        struct timeval rtv = {1, 0};
                        setsockopt(clientFd, SOL_SOCKET, SO_RCVTIMEO, &rtv, sizeof(rtv));
                        NSMutableData *authBuf = [NSMutableData data];
                        unsigned char b[2048];
                        BOOL gotLine = NO;
                        while (authBuf.length < 16384) {
                            ssize_t n = read(clientFd, b, sizeof(b));
                            if (n <= 0) break;
                            [authBuf appendBytes:b length:(NSUInteger)n];
                            NSRange r = [authBuf rangeOfData:nlData options:0 range:NSMakeRange(0, authBuf.length)];
                            if (r.location != NSNotFound) {
                                NSData *firstLine = [authBuf subdataWithRange:NSMakeRange(0, r.location)];
                                [authBuf replaceBytesInRange:NSMakeRange(0, r.location + 1) withBytes:NULL length:0];
                                NSDictionary *req = Dict([NSJSONSerialization JSONObjectWithData:firstLine options:0 error:nil]);
                                NSString *method = Text(req[@"method"]);
                                NSString *tok = Text(req[@"token"]);
                                if ([method isEqualToString:@"auth"] && ConstantTimeStringEquals(tok, expectedToken)) {
                                    if (hostFd >= 0) { close(hostFd); hostFd = -1; }
                                    hostFd = clientFd;
                                    hostAuthenticated = YES;
                                    hostAttached = [req[@"attachHost"] isKindOfClass:NSNumber.class] ? [req[@"attachHost"] boolValue] : YES;
                                    atomic_store(&tapCtx.suppressed, 0);
                                    syncConsumeEligibility();
                                    hostBuf = authBuf;
                                    struct timeval zeroTv = {0, 0};
                                    setsockopt(hostFd, SOL_SOCKET, SO_RCVTIMEO, &zeroTv, sizeof(zeroTv));
                                    NSArray *queued = [pendingWakeups copy];
                                    if (hostAttached) {
                                        [pendingWakeups removeAllObjects];
                                        unlink(wakeupFile.fileSystemRepresentation);
                                    }
                                    BOOL secActive = IsSecureEventInputEnabled() ? YES : NO;
                                    WriteFdJsonLine(hostFd, @{
                                        @"ok": @YES,
                                        @"authenticated": @YES,
                                        @"hotkey": hotkeyLabel,
                                        @"hostExecutable": hostExecutable ?: @"",
                                        @"language": chinese ? @"zh" : @"en",
                                        @"pid": @(getpid()),
                                        @"uid": @((NSUInteger)peerUid),
                                        @"hostAttached": hostAttached ? @YES : @NO,
                                        @"secureInputActive": secActive ? @YES : @NO,
                                        @"listenerActive": listenerActive ? @YES : @NO,
                                        @"listenerConsuming": listenerConsuming ? @YES : @NO,
                                        @"listenerBackend": listenerBackend,
                                        @"listenerDegradedReason": listenerDegradedReason,
                                        @"pendingWakeups": queued,
                                    });
                                    persistState();
                                } else {
                                    rejectedAuthCount += 1;
                                    WriteFdJsonLine(clientFd, @{@"ok": @NO, @"error": @"Unauthorized hotkey daemon token"});
                                    close(clientFd);
                                    persistState();
                                }
                                gotLine = YES;
                                break;
                            }
                        }
                        if (!gotLine) {
                            rejectedAuthCount += 1;
                            close(clientFd);
                            persistState();
                        }
                    }
                }
            }

            if (hostFd >= 0 && (FD_ISSET(hostFd, &rfds) || hostBuf.length > 0)) {
                if (FD_ISSET(hostFd, &rfds)) {
                    unsigned char tmp[4096];
                    ssize_t n = read(hostFd, tmp, sizeof(tmp));
                    if (n <= 0) {
                        // Abrupt host disconnect: recover borrowed hotkeys and stay ready for cold-start wakeup.
                        close(hostFd);
                        hostFd = -1;
                        if (hostAttached) {
                            hostCrashRecoveries += 1;
                            RestoreAllBorrowedSymbolicHotKeys();
                        }
                        hostAttached = NO;
                        hostAuthenticated = NO;
                        atomic_store(&tapCtx.suppressed, 0);
                        syncConsumeEligibility();
                        [hostBuf setLength:0];
                        persistState();
                        continue;
                    }
                    [hostBuf appendBytes:tmp length:(NSUInteger)n];
                }
                while (hostFd >= 0 && hostAuthenticated) {
                    NSRange r = [hostBuf rangeOfData:nlData options:0 range:NSMakeRange(0, hostBuf.length)];
                    if (r.location == NSNotFound) break;
                    NSData *line = [hostBuf subdataWithRange:NSMakeRange(0, r.location)];
                    [hostBuf replaceBytesInRange:NSMakeRange(0, r.location + 1) withBytes:NULL length:0];
                    if (!line.length) continue;
                    NSDictionary *req = Dict([NSJSONSerialization JSONObjectWithData:line options:0 error:nil]);
                    NSString *reqId = Text(req[@"id"]);
                    NSString *method = Text(req[@"method"]);
                    NSMutableDictionary *resp = [NSMutableDictionary dictionaryWithObject:@YES forKey:@"ok"];
                    if (reqId.length) resp[@"id"] = reqId;

                    if ([method isEqualToString:@"ping"] || [method isEqualToString:@"heartbeat"]) {
                        BOOL secActive = IsSecureEventInputEnabled() ? YES : NO;
                        resp[@"pid"] = @(getpid());
                        resp[@"uid"] = @((NSUInteger)geteuid());
                        resp[@"hostAttached"] = hostAttached ? @YES : @NO;
                        resp[@"secureInputActive"] = secActive ? @YES : @NO;
                        resp[@"secureInputDegraded"] = secActive ? @YES : @NO;
                        resp[@"listenerActive"] = listenerActive ? @YES : @NO;
                        resp[@"listenerConsuming"] = listenerConsuming ? @YES : @NO;
                        resp[@"listenerSuppressed"] = (atomic_load(&tapCtx.suppressed) != 0) ? @YES : @NO;
                        resp[@"listenerBackend"] = listenerBackend;
                        resp[@"listenerDegradedReason"] = listenerDegradedReason;
                        resp[@"osHotkeyCount"] = @(osHotkeyCount);
                        resp[@"consumedHotkeyCount"] = @(consumedHotkeyCount);
                        resp[@"uptimeMs"] = @(round(NowMs() - startedAtMs));
                        resp[@"pendingWakeups"] = @(pendingWakeups.count);
                        resp[@"rejectedAuthCount"] = @(rejectedAuthCount);
                        resp[@"hostCrashRecoveries"] = @(hostCrashRecoveries);
                        persistState();
                        WriteFdJsonLine(hostFd, resp);
                    } else if ([method isEqualToString:@"panelReady"]) {
                        if (hostAttached) finishWake();
                        persistState();
                        WriteFdJsonLine(hostFd, resp);
                    } else if ([method isEqualToString:@"detachHost"]) {
                        hostAttached = NO;
                        atomic_store(&tapCtx.suppressed, 0);
                        syncConsumeEligibility();
                        resp[@"hostAttached"] = @NO;
                        persistState();
                        WriteFdJsonLine(hostFd, resp);
                    } else if ([method isEqualToString:@"attachHost"]) {
                        hostAttached = YES;
                        syncConsumeEligibility();
                        NSArray *queued = [pendingWakeups copy];
                        [pendingWakeups removeAllObjects];
                        unlink(wakeupFile.fileSystemRepresentation);
                        resp[@"hostAttached"] = @YES;
                        resp[@"pendingWakeups"] = queued;
                        persistState();
                        WriteFdJsonLine(hostFd, resp);
                    } else if ([method isEqualToString:@"setSuppressed"]) {
                        BOOL sup = [req[@"suppressed"] isKindOfClass:NSNumber.class] && [req[@"suppressed"] boolValue];
                        atomic_store(&tapCtx.suppressed, sup ? 1 : 0);
                        resp[@"suppressed"] = sup ? @YES : @NO;
                        persistState();
                        WriteFdJsonLine(hostFd, resp);
                    } else if ([method isEqualToString:@"simulateHotkey"]) {
                        NSString *hk = Text(req[@"hotkey"]).length ? Text(req[@"hotkey"]) : hotkeyLabel;
                        BOOL forceSec = [req[@"simulateSecureInput"] isKindOfClass:NSNumber.class] && [req[@"simulateSecureInput"] boolValue];
                        BOOL simConsumed = [req[@"simulateConsumed"] isKindOfClass:NSNumber.class]
                            ? [req[@"simulateConsumed"] boolValue]
                            : listenerConsuming;
                        [resp addEntriesFromDictionary:dispatchHotkeyTrigger(hk, forceSec, simConsumed)];
                        WriteFdJsonLine(hostFd, resp);
                    } else if ([method isEqualToString:@"restoreBorrowed"]) {
                        RestoreAllBorrowedSymbolicHotKeys();
                        resp[@"restored"] = @YES;
                        WriteFdJsonLine(hostFd, resp);
                    } else if ([method isEqualToString:@"shutdown"]) {
                        resp[@"stopped"] = @YES;
                        WriteFdJsonLine(hostFd, resp);
                        shouldExit = YES;
                        break;
                    } else {
                        resp[@"ok"] = @NO;
                        resp[@"error"] = @"Unknown hotkey daemon method";
                        WriteFdJsonLine(hostFd, resp);
                    }
                }
            }
        }
    }

    finishWake();
    if (tapThreadSpawned) {
        pthread_mutex_lock(&tapCtx.lock);
        CFRunLoopRef rl = tapCtx.runLoop;
        pthread_mutex_unlock(&tapCtx.lock);
        if (rl) CFRunLoopStop(rl);
        pthread_join(tapThread, NULL);
    }
    pthread_mutex_destroy(&tapCtx.lock);
    pthread_cond_destroy(&tapCtx.cond);
    if (carbonHotKeyRef) UnregisterEventHotKey(carbonHotKeyRef);
    if (carbonHandlerRef) RemoveEventHandler(carbonHandlerRef);
    if (wakeupPipe[0] >= 0) close(wakeupPipe[0]);
    if (wakeupPipe[1] >= 0) close(wakeupPipe[1]);
    if (hostFd >= 0) close(hostFd);
    close(listenFd);
    unlink(socketPath.fileSystemRepresentation);
    unlink(stateFile.fileSystemRepresentation);
    RestoreAllBorrowedSymbolicHotKeys();
    return 0;
}

static BOOL WriteFramedJson(NSDictionary *payload) {
    static dispatch_once_t once;
    dispatch_once(&once, ^{ StdoutWriteLock = [NSObject new]; });
    NSData *output = [NSJSONSerialization dataWithJSONObject:payload options:0 error:nil];
    if (!output || output.length > 24 * 1024 * 1024) return NO;
    NSMutableData *framed = [NSMutableData dataWithCapacity:output.length + 1];
    [framed appendData:output];
    const unsigned char nl = '\n';
    [framed appendBytes:&nl length:1];
    @synchronized(StdoutWriteLock) {
        const unsigned char *bytes = framed.bytes;
        NSUInteger offset = 0;
        while (offset < framed.length) {
            ssize_t written = write(STDOUT_FILENO, bytes + offset, framed.length - offset);
            if (written <= 0) return NO;
            offset += (NSUInteger)written;
        }
    }
    return YES;
}

static void RunSessionWorkerLoop(NSData *leftover) {
    RunningSessionLoop = YES;
    ResidentPool = [ResidentCapturePool new];
    if (!ManualAxAttemptedPids) ManualAxAttemptedPids = [NSMutableSet set];
    KlausOverlaySetEventEmitter(^(NSDictionary *event) {
        WriteFramedJson(event);
    });
    NSMutableData *pending = leftover.length ? [leftover mutableCopy] : [NSMutableData data];
    const unsigned char newlineByte = '\n';
    NSData *newline = [NSData dataWithBytes:&newlineByte length:1];
    if (!WriteFramedJson(@{@"ok": @YES, @"event": @"sessionReady"})) {
        [ResidentPool stopSynchronously];
        return;
    }
    @try {
        while (!Cancelled && getppid() == Parent) {
            // Drain any already-buffered newline-delimited frames before blocking on stdin.
            NSRange frame = [pending rangeOfData:newline options:0 range:NSMakeRange(0, pending.length)];
            if (frame.location == NSNotFound) {
                [ResidentPool stopIfIdle];
                [DisplayPool stopIfIdle];
                fd_set rfds;
                FD_ZERO(&rfds);
                FD_SET(STDIN_FILENO, &rfds);
                struct timeval tv;
                tv.tv_sec = 0;
                tv.tv_usec = 50000;
                int ready = select(STDIN_FILENO + 1, &rfds, NULL, NULL, &tv);
                if (ready < 0) {
                    if (errno == EINTR) continue;
                    break;
                }
                if (ready == 0) continue;
                unsigned char buf[8192];
                ssize_t count = read(STDIN_FILENO, buf, sizeof(buf));
                if (count <= 0) break;
                [pending appendBytes:buf length:(NSUInteger)count];
                if (pending.length > 512 * 1024) break;
                continue;
            }
            @autoreleasepool {
                NSData *line = [pending subdataWithRange:NSMakeRange(0, frame.location)];
                [pending replaceBytesInRange:NSMakeRange(0, frame.location + 1) withBytes:NULL length:0];
                if (!line.length) continue;
                NSDictionary *request = nil;
                @try { request = Dict([NSJSONSerialization JSONObjectWithData:line options:0 error:nil]); }
                @catch (NSException *ignored) { (void)ignored; break; }
                NSMutableDictionary *response = [NSMutableDictionary dictionary];
                for (NSString *key in @[@"resourceId", @"operationId", @"generation", @"sequence"]) {
                    if (request[key]) response[key] = request[key];
                }
                StartedAt = CFAbsoluteTimeGetCurrent();
                OperationDeadline = 118;
                PostedAt = 0;
                ActionStarted = NO;
                CooldownUntil = 0;
                BOOL shouldExit = NO;
                @try {
                    NSString *method = Text(request[@"method"]);
                    NSDictionary *args = request[@"args"] ? Dict(request[@"args"]) : @{};
                    if ([method isEqualToString:@"shutdown"]) {
                        KlausOverlayShutdown();
                        StopForegroundWatchRpc();
                        StopDeltaFrameStreamRpc();
                        [ResidentPool stopSynchronously];
                        [DisplayPool stopAll];
                        [ActiveReviewRecorder stop];
                        ReleaseAllAxEnablementAssertions();
                        RestoreAllBorrowedSymbolicHotKeys();
                        SetSystemCursorIsolated(NO);
                        response[@"ok"] = @YES;
                        response[@"result"] = @{@"stopped": @YES};
                        shouldExit = YES;
                    } else if ([method isEqualToString:@"invalidateCapture"]) {
                        [ResidentPool stopSynchronously];
                        [DisplayPool stopAll];
                        LastPreActionLumaGrid = nil;
                        response[@"ok"] = @YES;
                        LastDeliveredDesktopFrameSeq = 0;
                        LastObservedPointerDisplayId = 0;
                        response[@"result"] = @{@"invalidated": @YES};
                    } else {
                        if (!Text(request[@"resourceId"]).length || !Text(request[@"operationId"]).length) Fail(@"Native request identity is missing");
                        Numeric(request[@"generation"], 1, 9007199254740991);
                        Numeric(request[@"sequence"], 1, 9007199254740991);
                        if (([method isEqualToString:@"action"] || [method isEqualToString:@"desktopAction"]) && args[@"duration"]) {
                            OperationDeadline = fmax(OperationDeadline, 13 + Numeric(args[@"duration"], 0, 30) * ([Text(args[@"name"]) isEqualToString:@"click"] ? Numeric(args[@"click_count"], 1, 5) : 1));
                        }
                        Check();
                        id result = nil;
                        if (KlausOverlayHandlesMethod(method)) result = KlausOverlayHandleRpc(method, args);
                        else if ([method isEqualToString:@"resolve"]) result = Resolve(Text(args[@"input"]));
                        else if ([method isEqualToString:@"listApps"]) result = ListApps();
                        else if ([method isEqualToString:@"activate"]) result = Activate(args);
                        else if ([method isEqualToString:@"windowFrame"]) result = SetWindowFrame(args);
                        else if ([method isEqualToString:@"setForegroundWatch"]) result = SetForegroundWatchRpc(args);
                        else if ([method isEqualToString:@"state"]) result = State(args);
                        else if ([method isEqualToString:@"desktopState"]) result = DesktopState(args);
                        else if ([method isEqualToString:@"appshot"]) result = Appshot(args);
                        else if ([method isEqualToString:@"action"]) result = Action(args);
                        else if ([method isEqualToString:@"desktopAction"]) result = DesktopAction(args);
                        else if ([method isEqualToString:@"batchExecute"]) result = BatchExecute(args);
                        else if ([method isEqualToString:@"triggerSymbolicHotKey"]) result = TriggerSymbolicHotKey(args);
                        else if ([method isEqualToString:@"borrowSymbolicHotKey"]) result = BorrowSymbolicHotKeyRpc(args);
                        else if ([method isEqualToString:@"restoreSymbolicHotKey"]) result = RestoreSymbolicHotKeyRpc(args);
                        else if ([method isEqualToString:@"axState"]) result = AxState(args);
                        else if ([method isEqualToString:@"releaseAxAssertions"]) result = ReleaseAxAssertions();
                        else if ([method isEqualToString:@"setCursorIsolation"]) result = SetCursorIsolationRpc(args);
                        else if ([method isEqualToString:@"setVirtualInputRouting"]) result = SetVirtualInputRoutingRpc(args);
                        else if ([method isEqualToString:@"setCompanionGestureTap"]) result = SetCompanionGestureTapRpc(args);
                        else if ([method isEqualToString:@"startReviewRecording"]) result = StartReviewRecordingRpc(args);
                        else if ([method isEqualToString:@"appendReviewFrame"]) result = AppendReviewFrameRpc(args);
                        else if ([method isEqualToString:@"appendReviewAudio"]) result = AppendReviewAudioRpc(args);
                        else if ([method isEqualToString:@"stopReviewRecording"]) result = StopReviewRecordingRpc();
                        else if ([method isEqualToString:@"startDeltaFrameStream"]) result = StartDeltaFrameStreamRpc(args);
                        else if ([method isEqualToString:@"updateDeltaFrameStream"]) result = UpdateDeltaFrameStreamRpc(args);
                        else if ([method isEqualToString:@"stopDeltaFrameStream"]) result = StopDeltaFrameStreamRpc();
                        else if ([method isEqualToString:@"deltaFrameStreamStatus"]) result = DeltaFrameStreamStatusRpc();
                        else if ([method isEqualToString:@"systemSettingsWindowBounds"]) result = SystemSettingsWindowBoundsInfo();
                        else if ([method isEqualToString:@"foregroundWindow"]) result = [args[@"contextOnly"] boolValue] ? CaptureForegroundSnapshotPayload() : ForegroundWindowInfo();
                        else if ([method isEqualToString:@"evaluatePrivacyRedaction"]) result = EvaluatePrivacyRedactionRpc(args);
                        else if ([method isEqualToString:@"setExcludedWindowIds"]) result = SetExcludedWindowIdsRpc(args);
                        else Fail(@"Unknown Computer Use native method");
                        Check();
                        response[@"ok"] = @YES;
                        response[@"result"] = result ?: @{};
                    }
                } @catch (NSException *error) {
                    response[@"ok"] = @NO;
                    response[@"error"] = [error.name isEqualToString:@"ComputerUse"] ? error.reason : @"Computer Use native operation failed";
                } @finally {
                    if (InputSource) { CFRelease(InputSource); InputSource = NULL; }
                }
                response[@"postedAt"] = @(PostedAt);
                response[@"actionStarted"] = (ActionStarted ? @YES : @NO);
                if (CooldownUntil > 0) response[@"cooldownUntil"] = @(CooldownUntil);
                if (!WriteFramedJson(response)) break;
                if (shouldExit) break;
            }
        }
    } @finally {
        KlausOverlayShutdown();
        KlausOverlaySetEventEmitter(nil);
        StopForegroundWatchRpc();
        StopDeltaFrameStreamRpc();
        [ResidentPool stopSynchronously];
        ResidentPool = nil;
        [DisplayPool stopAll];
        DisplayPool = nil;
        [ActiveReviewRecorder stop];
        ActiveReviewRecorder = nil;
        ReleaseSyntheticHeldInputs();
        ReleaseAllAxEnablementAssertions();
        RestoreAllBorrowedSymbolicHotKeys();
        ResetSharedIoHidConnect();
        SetSystemCursorIsolated(NO);
        SetCompanionGestureTapRpc(@{@"enabled": @NO});
        RunningSessionLoop = NO;
    }
}

static void RunSessionLoop(NSData *leftover) {
#ifdef KLAUS_EMBEDDED_VOICE
    extern void KlausStartVoiceChannel(void);
    if (getenv("KLAUS_VOICE_PIPES")) KlausStartVoiceChannel();
#endif
    // Initialize AppKit lazily as Accessory (no Dock icon, allows non-activating NSPanel overlays).
    // Pump NSEvent/RunLoop directly without [NSApp finishLaunching] so the helper avoids
    // loading menu-bar/LaunchServices/SCIM resources that bloat resident memory.
    // The outer pool lasts until the session exits. Drain startup temporaries
    // before the first panel and its graphics resources are allocated.
    @autoreleasepool {
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
    }
    malloc_zone_pressure_relief(NULL, 0);
    __block BOOL keepRunning = YES;
    dispatch_queue_t rpcQueue = dispatch_queue_create("com.klaus.computer-use.rpc", DISPATCH_QUEUE_SERIAL);
    dispatch_async(rpcQueue, ^{
        @autoreleasepool {
            RunSessionWorkerLoop(leftover);
        }
        dispatch_async(dispatch_get_main_queue(), ^{
            keepRunning = NO;
            NSEvent *wake = [NSEvent otherEventWithType:NSEventTypeApplicationDefined
                location:NSZeroPoint modifierFlags:0 timestamp:0 windowNumber:0
                context:nil subtype:0 data1:0 data2:0];
            [NSApp postEvent:wake atStart:YES];
        });
    });
    while (keepRunning) {
        @autoreleasepool {
            NSEvent *event = [NSApp nextEventMatchingMask:NSEventMaskAny
                untilDate:[NSDate distantFuture]
                inMode:NSDefaultRunLoopMode
                dequeue:YES];
            if (event) {
                // A nonactivating panel has no app menu. Let its own first responder
                // handle Return and Escape (including marked text) before menu lookup.
                if (event.type == NSEventTypeKeyDown && (event.keyCode == 36 || event.keyCode == 76 || event.keyCode == 53)
                    && event.window.isKeyWindow && KlausOverlayIsInputFocused()
                    && !(event.modifierFlags & (NSEventModifierFlagCommand | NSEventModifierFlagOption | NSEventModifierFlagControl))) {
                    [event.window sendEvent:event];
                } else {
                    [NSApp sendEvent:event];
                }
            }
        }
    }
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        Parent = getppid(); StartedAt = CFAbsoluteTimeGetCurrent(); signal(SIGTERM, Stop); signal(SIGINT, Stop); signal(SIGPIPE, SIG_IGN);
        if (argc == 2 && strcmp(argv[1], "--panel-symbols") == 0) return KlausWriteSymbolMasks();
        if (argc > 1 && strcmp(argv[1], "--cold-panel") == 0) {
            return RunColdPanel(argc > 2 && strcmp(argv[2], "zh") == 0);
        }
        if (argc > 1 && strcmp(argv[1], "--hotkey-daemon") == 0) {
            return RunHotkeyDaemon(argc, argv);
        }
        NSMutableData *input = [NSMutableData data]; NSMutableData *leftover = [NSMutableData data]; unsigned char chunk[8192]; ssize_t count;
        const unsigned char newlineByte = '\n'; NSData *newline = [NSData dataWithBytes:&newlineByte length:1];
        while ((count = read(STDIN_FILENO, chunk, sizeof(chunk))) > 0) {
            [input appendBytes:chunk length:(NSUInteger)count];
            // A framed request ends at its first newline; long-lived operations keep watching stdin.
            NSRange frame = [input rangeOfData:newline options:0 range:NSMakeRange(0, input.length)];
            if (frame.location != NSNotFound) {
                [leftover appendData:[input subdataWithRange:NSMakeRange(frame.location + 1, input.length - frame.location - 1)]];
                [input setLength:frame.location]; break;
            }
            if (input.length > 256 * 1024) return 2;
        }
        NSDictionary *request = Dict([NSJSONSerialization JSONObjectWithData:input options:0 error:nil]); NSMutableDictionary *response = [NSMutableDictionary dictionary];
        for (NSString *key in @[@"resourceId", @"operationId", @"generation", @"sequence"]) if (request[key]) response[key] = request[key];
        @try {
            if (!Text(request[@"resourceId"]).length || !Text(request[@"operationId"]).length) Fail(@"Native request identity is missing");
            Numeric(request[@"generation"], 1, 9007199254740991); Numeric(request[@"sequence"], 1, 9007199254740991);
            NSString *method = Text(request[@"method"]); NSDictionary *args = Dict(request[@"args"]); id result = nil;
            if ([method isEqualToString:@"promptLoginPassword"]) OperationDeadline = 180;
            if (([method isEqualToString:@"action"] || [method isEqualToString:@"desktopAction"]) && args[@"duration"]) OperationDeadline = fmax(OperationDeadline, 13 + Numeric(args[@"duration"], 0, 30) * ([Text(args[@"name"]) isEqualToString:@"click"] ? Numeric(args[@"click_count"], 1, 5) : 1));
            Check();
            if ([method isEqualToString:@"capabilities"]) {
                NSDictionary *secure = SecureInputStatus();
                result = @{@"version": @1, @"supported": @YES, @"autoUnlock": @YES, @"audio": @YES, @"desktop": @YES, @"persistentSession": @YES, @"nativeOverlay": @YES, @"deltaFrameStream": @YES, @"windowFrame": @YES, @"foregroundWatch": @YES, @"hotkeyDaemon": @YES, @"secureInputActive": secure[@"active"], @"permissions": @{@"accessibility": (AXIsProcessTrusted() ? @YES : @NO), @"screenRecording": (CGPreflightScreenCaptureAccess() ? @YES : @NO), @"input": (CGPreflightPostEventAccess() ? @YES : @NO)}};
            }
            else if ([method isEqualToString:@"sessionLoop"]) { RunSessionLoop(leftover); return 0; }
            else if ([method isEqualToString:@"loginPasswordPresence"]) result = @{@"hasLoginPassword": [KlausSystemLockScreenPlatform() hasPassword] ? @YES : @NO};
            else if ([method isEqualToString:@"promptLoginPassword"]) result = KlausPromptLoginPassword(KlausSystemLockScreenPlatform(), Text(request[@"operationId"]), ^{ Check(); });
            else if ([method isEqualToString:@"deleteLoginPassword"]) { Check(); [KlausSystemLockScreenPlatform() removePasswordOwnedBy:nil]; result = @{@"deleted": @YES}; }
            else if ([method isEqualToString:@"discardLoginPassword"]) {
                NSString *owner = Text(args[@"owner"]); if (![[NSUUID alloc] initWithUUIDString:owner]) Fail(@"Invalid password operation owner");
                Check(); [KlausSystemLockScreenPlatform() removePasswordOwnedBy:owner]; result = @{@"deleted": @YES};
            }
            else if ([method isEqualToString:@"resolve"]) result = Resolve(Text(args[@"input"]));
            else if ([method isEqualToString:@"listApps"]) result = ListApps();
            else if ([method isEqualToString:@"activate"]) result = Activate(args);
            else if ([method isEqualToString:@"windowFrame"]) result = SetWindowFrame(args);
            else if ([method isEqualToString:@"state"]) result = State(args);
            else if ([method isEqualToString:@"desktopState"]) result = DesktopState(args);
            else if ([method isEqualToString:@"appshot"]) result = Appshot(args);
            else if ([method isEqualToString:@"action"]) result = Action(args);
            else if ([method isEqualToString:@"desktopAction"]) result = DesktopAction(args);
            else if ([method isEqualToString:@"batchExecute"]) result = BatchExecute(args);
            else if ([method isEqualToString:@"triggerSymbolicHotKey"]) result = TriggerSymbolicHotKey(args);
            else if ([method isEqualToString:@"borrowSymbolicHotKey"]) result = BorrowSymbolicHotKeyRpc(args);
            else if ([method isEqualToString:@"restoreSymbolicHotKey"]) result = RestoreSymbolicHotKeyRpc(args);
            else if ([method isEqualToString:@"axState"]) result = AxState(args);
            else if ([method isEqualToString:@"releaseAxAssertions"]) result = ReleaseAxAssertions();
            else if ([method isEqualToString:@"setCursorIsolation"]) result = SetCursorIsolationRpc(args);
            else if ([method isEqualToString:@"startReviewRecording"]) result = StartReviewRecordingRpc(args);
            else if ([method isEqualToString:@"appendReviewFrame"]) result = AppendReviewFrameRpc(args);
            else if ([method isEqualToString:@"appendReviewAudio"]) result = AppendReviewAudioRpc(args);
            else if ([method isEqualToString:@"stopReviewRecording"]) result = StopReviewRecordingRpc();
            else if ([method isEqualToString:@"systemSettingsWindowBounds"]) result = SystemSettingsWindowBoundsInfo();
            else if ([method isEqualToString:@"foregroundWindow"]) result = [args[@"contextOnly"] boolValue] ? CaptureForegroundSnapshotPayload() : ForegroundWindowInfo();
            else if ([method isEqualToString:@"recordAudio"]) result = RecordAudio(args, leftover);
            else if ([method isEqualToString:@"watchEscape"]) { WatchEscape(leftover); return 0; }
            else if ([method isEqualToString:@"watchLockedUse"]) { WatchLockedUse(leftover); return 0; }
            else if ([method isEqualToString:@"watchUserYield"]) { WatchUserYield(args, leftover); return 0; }
            else if ([method isEqualToString:@"watchHistory"]) { WatchHistory(leftover); return 0; }
            else Fail(@"Unknown Computer Use native method");
            Check(); response[@"ok"] = @YES; response[@"result"] = result ?: @{};
        } @catch (NSException *error) { response[@"ok"] = @NO; response[@"error"] = [error.name isEqualToString:@"ComputerUse"] ? error.reason : @"Computer Use native operation failed"; }
        @finally { if (InputSource) { CFRelease(InputSource); InputSource = NULL; } }
        response[@"postedAt"] = @(PostedAt);
        response[@"actionStarted"] = ActionStarted ? @YES : @NO;
        if (CooldownUntil > 0) response[@"cooldownUntil"] = @(CooldownUntil);
        NSData *output = [NSJSONSerialization dataWithJSONObject:response options:0 error:nil];
        if (!output || output.length > 24 * 1024 * 1024) return 3;
        const unsigned char *bytes = output.bytes; NSUInteger offset = 0;
        while (offset < output.length) { ssize_t written = write(STDOUT_FILENO, bytes + offset, output.length - offset); if (written <= 0) return 4; offset += (NSUInteger)written; }
        return 0;
    }
}
