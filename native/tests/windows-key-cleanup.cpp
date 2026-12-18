// Compile as a standalone C++20 test. No keyboard input is posted.
#include <cassert>
#include <cstdio>

#ifdef _WIN32
#define NOMINMAX
#include <windows.h>
#else
// Only the fields read by the release planner are needed on non-Windows hosts.
using DWORD = unsigned int;
using UINT = unsigned int;
using WORD = unsigned short;
constexpr DWORD INPUT_KEYBOARD = 1, KEYEVENTF_EXTENDEDKEY = 1, KEYEVENTF_KEYUP = 2, KEYEVENTF_UNICODE = 4, KEYEVENTF_SCANCODE = 8;
struct INPUT {
    DWORD type;
    struct { WORD wVk, wScan; DWORD dwFlags; } ki;
};
#endif

#include "../computer-use/windows-key-cleanup.h"

static INPUT key(WORD code, DWORD flags = 0, WORD scan = 0) {
    INPUT event{};
    event.type = INPUT_KEYBOARD;
    event.ki.wVk = code;
    event.ki.wScan = scan;
    event.ki.dwFlags = flags;
    return event;
}

static void expect(const std::vector<INPUT>& events, UINT accepted, const std::vector<INPUT>& expected) {
    const auto releases = PendingKeyReleases(events, accepted);
    assert(releases.size() == expected.size());
    for (size_t i = 0; i < releases.size(); ++i) {
        assert(releases[i].type == INPUT_KEYBOARD);
        assert(releases[i].ki.wVk == expected[i].ki.wVk);
        assert(releases[i].ki.wScan == expected[i].ki.wScan);
        assert(releases[i].ki.dwFlags == (expected[i].ki.dwFlags | KEYEVENTF_KEYUP));
    }
}

int main() {
    const auto win = key(0, KEYEVENTF_SCANCODE | KEYEVENTF_EXTENDEDKEY, 0x5B);
    const auto shift = key(0, KEYEVENTF_SCANCODE, 0x2A);
    const auto alt = key(0, KEYEVENTF_SCANCODE, 0x38);
    const auto letter = key(0, KEYEVENTF_SCANCODE, 0x1E);
    const auto up = [](INPUT event) { event.ki.dwFlags |= KEYEVENTF_KEYUP; return event; };
    const std::vector<INPUT> chord{win, shift, alt, letter, up(letter), up(alt), up(shift), up(win)};
    expect(chord, 0, {});
    expect(chord, 2, {shift, win});
    expect(chord, 4, {letter, alt, shift, win});
    expect(chord, 5, {alt, shift, win});
    expect(chord, 6, {shift, win});
    expect(chord, 8, {});
    expect({shift, alt, shift}, 3, {alt, shift});
    expect({shift, alt, up(shift), shift}, 4, {shift, alt});
    const auto right = key(0, KEYEVENTF_SCANCODE | KEYEVENTF_EXTENDEDKEY, 0x38);
    expect({alt, right, up(alt)}, 3, {right});
    const auto text = key(0, KEYEVENTF_UNICODE, 42);
    expect({text, up(text), key(0, KEYEVENTF_UNICODE, 43), INPUT{}}, 4, {key(0, KEYEVENTF_UNICODE, 43)});
    std::puts("Windows key cleanup: 10 cases passed");
}
