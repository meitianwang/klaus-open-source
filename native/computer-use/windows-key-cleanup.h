#pragma once

#include <algorithm>
#include <vector>

// SendInput accepts a prefix. Retain one release per held key in press order;
// repeats do not move a key, but a release followed by a new press does.
inline std::vector<INPUT> PendingKeyReleases(const std::vector<INPUT>& events, UINT accepted) {
    std::vector<INPUT> held;
    for (UINT i = 0; i < accepted; ++i) {
        const auto& event = events[i];
        if (event.type != INPUT_KEYBOARD) continue;
        const auto match = std::find_if(held.begin(), held.end(), [&](const INPUT& other) {
            constexpr DWORD identityFlags = KEYEVENTF_EXTENDEDKEY | KEYEVENTF_UNICODE;
            return event.ki.wVk == other.ki.wVk && event.ki.wScan == other.ki.wScan &&
                   (event.ki.dwFlags & identityFlags) == (other.ki.dwFlags & identityFlags);
        });
        if (event.ki.dwFlags & KEYEVENTF_KEYUP) {
            if (match != held.end()) held.erase(match);
        } else if (match == held.end()) {
            held.push_back(event);
            held.back().ki.dwFlags |= KEYEVENTF_KEYUP;
        }
    }
    std::reverse(held.begin(), held.end());
    return held;
}
