#define NOMINMAX
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <ole2.h>
#include <propidl.h>
#include <UIAutomation.h>
#include <dwmapi.h>
#include <shellapi.h>
#include <tlhelp32.h>
#include <wtsapi32.h>
#include <d3d11.h>
#include <dxgi1_2.h>
#include <wincodec.h>
#include <wincrypt.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <winrt/Windows.Data.Json.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Foundation.Collections.h>
#include <winrt/Windows.Foundation.Metadata.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <functional>
#include <iostream>
#include <map>
#include <set>
#include <string>
#include <string_view>
#include <stdexcept>
#include <cstdint>
#include <cwctype>
#include <thread>
#include <vector>
#include <fcntl.h>
#include <io.h>
#include "windows-key-cleanup.h"

using namespace winrt;
using namespace winrt::Windows::Data::Json;
using namespace winrt::Windows::Graphics::Capture;
using namespace winrt::Windows::Graphics::DirectX;
using namespace winrt::Windows::Graphics::DirectX::Direct3D11;
using Clock = std::chrono::steady_clock;

// Lossy quality and long-edge budgets for observation frames: keeps repeated
// per-turn payloads compact while UI text stays legible.
constexpr float ObservationJpegQuality = 0.7f;
constexpr float FastObservationJpegQuality = 0.65f;
constexpr float OriginalObservationJpegQuality = 0.8f;
constexpr double DefaultObservationMaxDimension = 1280.0;
constexpr double FastObservationMaxDimension = 1024.0;
constexpr double OriginalObservationMaxDimension = 2560.0;

struct CaptureOptions {
    double maxDimension = DefaultObservationMaxDimension;
    float jpegQuality = ObservationJpegQuality;
    bool hasCrop = false;
    double cropX = 0.0;
    double cropY = 0.0;
    double cropW = 1.0;
    double cropH = 1.0;
};

// This process performs one OS operation. No COM object or desktop state is
// shared with another request, the Electron UI thread, or a session owner.
static std::atomic<bool> cancelled{false};
static Clock::time_point started;
static double postedAt = 0;
static double operationDeadline = 118;
struct Cleanup { std::function<void()> run; ~Cleanup() { try { run(); } catch (...) {} } };
struct Handle { HANDLE value; ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); } };
struct BString { BSTR value = nullptr; ~BString() { SysFreeString(value); } };
[[noreturn]] static void Fail(const char* reason) { throw std::runtime_error(reason); }
static void Check() {
    if (cancelled.load()) Fail("Computer Use operation was cancelled");
    if (std::chrono::duration<double>(Clock::now() - started).count() > operationDeadline) Fail("Computer Use native operation exceeded its deadline");
}
static void Require(HRESULT result, const char* message) { Check(); if (FAILED(result)) Fail(message); }
static double Now() { return std::chrono::duration<double, std::milli>(std::chrono::system_clock::now().time_since_epoch()).count(); }
static void Pause(int milliseconds) {
    auto end = Clock::now() + std::chrono::milliseconds(milliseconds);
    while (Clock::now() < end) { Check(); std::this_thread::sleep_for(std::chrono::milliseconds(5)); }
}
static JsonValue S(std::wstring_view text) { return JsonValue::CreateStringValue(hstring(text)); }
static JsonValue N(double number) { return JsonValue::CreateNumberValue(number); }
static JsonValue B(bool value) { return JsonValue::CreateBooleanValue(value); }
static std::wstring Text(const JsonObject& object, const wchar_t* key, size_t limit = 4096, bool empty = false) {
    auto value = object.GetNamedValue(key, JsonValue::CreateNullValue());
    if (value.ValueType() != JsonValueType::String) { if (empty) return {}; Fail("Native string argument is missing"); }
    std::wstring text(value.GetString());
    if ((!empty && text.empty()) || text.size() > limit || text.find(L'\0') != std::wstring::npos) Fail("Invalid native string argument");
    return text;
}
static double Number(const JsonObject& object, const wchar_t* key, double low, double high) {
    auto value = object.GetNamedValue(key, JsonValue::CreateNullValue());
    if (value.ValueType() != JsonValueType::Number) Fail("Invalid native numeric argument");
    double result = value.GetNumber();
    if (!std::isfinite(result) || result < low || result > high) Fail("Native numeric argument is outside its range");
    return result;
}
static std::wstring Lower(std::wstring value) {
    std::transform(value.begin(), value.end(), value.begin(), [](wchar_t c) { return static_cast<wchar_t>(towlower(c)); }); return value;
}
static std::wstring Canonical(const std::wstring& path) {
    Handle file{CreateFileW(path.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr)};
    if (file.value == INVALID_HANDLE_VALUE) Fail("Application path could not be read");
    std::wstring output(32768, L'\0'); DWORD length = GetFinalPathNameByHandleW(file.value, output.data(), static_cast<DWORD>(output.size()), FILE_NAME_NORMALIZED);
    if (!length || length >= output.size()) Fail("Application path could not be resolved"); output.resize(length);
    if (output.starts_with(L"\\\\?\\UNC\\")) output = L"\\\\" + output.substr(8);
    else if (output.starts_with(L"\\\\?\\")) output.erase(0, 4);
    return output;
}
static std::wstring ProcessPath(DWORD pid) {
    Handle process{OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid)};
    if (!process.value) return {};
    std::wstring path(32768, L'\0'); DWORD length = static_cast<DWORD>(path.size());
    if (!QueryFullProcessImageNameW(process.value, 0, path.data(), &length)) return {};
    path.resize(length); try { return Canonical(path); } catch (...) { return {}; }
}
static std::wstring BaseName(const std::wstring& path) {
    auto offset = path.find_last_of(L"\\/"); auto name = offset == std::wstring::npos ? path : path.substr(offset + 1);
    if (Lower(name).ends_with(L".exe")) name.resize(name.size() - 4); return name;
}
static std::wstring WindowTitle(HWND window) {
    if (!window) return {};
    int len = GetWindowTextLengthW(window);
    if (len <= 0) return {};
    if (len > 1024) len = 1024;
    std::wstring buf(static_cast<size_t>(len) + 1, L'\0');
    int copied = GetWindowTextW(window, buf.data(), len + 1);
    if (copied <= 0) return {};
    buf.resize(static_cast<size_t>(copied));
    return buf;
}
static bool IsPrivacyProtectedExe(const std::wstring& path) {
    auto name = Lower(BaseName(path));
    if (name.empty()) return false;
    static const std::set<std::wstring> protectedNames{
        L"1password", L"bitwarden", L"dashlane", L"lastpass", L"nordpass",
        L"protonpass", L"proton pass", L"keepass", L"keepassxc",
        L"windowsterminal", L"wt", L"cmd", L"powershell", L"pwsh", L"conhost",
        L"alacritty", L"mintty", L"wezterm", L"wezterm-gui", L"kitty", L"warp",
        L"ghostty", L"rio", L"waveterm",
        L"duckduckgo",
    };
    return protectedNames.count(name) > 0;
}
static bool IsKnownBrowserExe(const std::wstring& path) {
    auto name = Lower(BaseName(path));
    static const std::set<std::wstring> browsers{
        L"chrome", L"msedge", L"firefox", L"brave", L"opera", L"vivaldi",
        L"chromium", L"arc", L"zen", L"waterfox", L"librewolf", L"floorp", L"duckduckgo",
    };
    return browsers.count(name) > 0;
}
static bool IsPrivateBrowserWindowTitle(const std::wstring& title, const std::wstring& path) {
    if (title.empty()) return false;
    auto lower = Lower(title);
    static const std::vector<std::wstring> unambiguous{
        L"private browsing", L"inprivate", L"incognito", L"private window",
        L"navigation priv\u00e9e", L"privates surfen", L"inkognito",
        L"navegaci\u00f3n privada", L"navigazione anonima", L"navigazione in incognito",
        L"navega\u00e7\u00e3o privada", L"priv\u00e9navigatie", L"tryb prywatny",
        L"\u0440\u0435\u0436\u0438\u043c \u0438\u043d\u043a\u043e\u0433\u043d\u0438\u0442\u043e",
        L"\u043f\u0440\u0438\u0432\u0430\u0442\u043d\u044b\u0439 \u043f\u0440\u043e\u0441\u043c\u043e\u0442\u0440",
        L"privatno pregledavanje",
        L"\u30d7\u30e9\u30a4\u30d9\u30fc\u30c8\u30d6\u30e9\u30a6\u30ba",
        L"\u30d7\u30e9\u30a4\u30d9\u30fc\u30c8", L"\u30b7\u30fc\u30af\u30ec\u30c3\u30c8",
        L"\uc2dc\ud06c\ub9bf", L"\uc0ac\uc0dd\ud65c \ubcf4\ud638",
        L"\u65e0\u75d5\u6d4f\u89c8", L"\u7121\u75d5\u700f\u89bd",
        L"\u65e0\u75d5\u6a21\u5f0f", L"\u7121\u75d5\u6a21\u5f0f",
        L"\u65e0\u75d5\u7a97\u53e3", L"\u7121\u75d5\u8996\u7a97",
        L"\u9690\u79c1\u6d4f\u89c8", L"\u96b1\u79c1\u700f\u89bd",
        L"\u9690\u79c1\u7a97\u53e3", L"\u96b1\u79c1\u8996\u7a97",
        L"\u79c1\u5bc6\u6d4f\u89c8", L"\u79c1\u5bc6\u700f\u89bd",
        L"\u79c1\u4eba\u6d4f\u89c8", L"\u79c1\u4eba\u700f\u89bd",
    };
    for (const auto& marker : unambiguous) {
        if (lower.find(marker) != std::wstring::npos) return true;
    }
    if (IsKnownBrowserExe(path)) {
        static const std::vector<std::wstring> browserScoped{
            L"(private)", L"[private]", L"- private", L"\u2014 private", L"\u2013 private",
            L"\u65e0\u75d5", L"\u7121\u75d5", L"gizli",
        };
        for (const auto& marker : browserScoped) {
            if (lower.find(marker) != std::wstring::npos) return true;
        }
    }
    return false;
}
static bool IsSecureDesktopActive() {
    HDESK desktop = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
    if (!desktop) {
        DWORD err = GetLastError();
        return err == ERROR_ACCESS_DENIED || err == ERROR_BUSY;
    }
    Cleanup release{[&] { CloseDesktop(desktop); }};
    wchar_t name[256]{};
    DWORD needed = 0;
    if (!GetUserObjectInformationW(desktop, UOI_NAME, name, sizeof(name), &needed)) return true;
    auto lowerName = Lower(name);
    return lowerName != L"default";
}
struct AppWindow { HWND hwnd; DWORD pid; std::wstring path, title; };
static std::vector<AppWindow> AppWindows() {
    std::vector<AppWindow> result;
    if (!EnumWindows([](HWND hwnd, LPARAM parameter) -> BOOL {
        auto& rows = *reinterpret_cast<std::vector<AppWindow>*>(parameter);
        if ((!IsWindowVisible(hwnd) && !IsIconic(hwnd)) || GetWindow(hwnd, GW_OWNER)) return TRUE;
        wchar_t title[4096]{};
        if (!GetWindowTextW(hwnd, title, 4096)) {
            RECT bounds{};
            if (!IsWindowVisible(hwnd) || (GetWindowLongPtrW(hwnd, GWL_EXSTYLE) & WS_EX_TOOLWINDOW)
                || FAILED(DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &bounds, sizeof(bounds)))
                || bounds.right - bounds.left < 60 || bounds.bottom - bounds.top < 40) return TRUE;
        }
        DWORD pid = 0; GetWindowThreadProcessId(hwnd, &pid); auto path = ProcessPath(pid);
        if (!path.empty()) rows.push_back({hwnd, pid, std::move(path), title});
        return rows.size() < 1024;
    }, reinterpret_cast<LPARAM>(&result)) && result.size() < 1024) Fail("Application enumeration failed");
    Check(); return result;
}
static JsonObject Identity(const std::wstring& path, const std::wstring& input, DWORD pid = 0) {
    JsonObject value; value.Insert(L"input", S(input)); value.Insert(L"name", S(BaseName(path))); value.Insert(L"path", S(path));
    if (pid) value.Insert(L"pid", N(pid)); return value;
}
static JsonObject Resolve(const std::wstring& input) {
    std::map<DWORD, AppWindow> matches; auto token = Lower(input);
    bool absolute = (input.size() > 2 && input[1] == L':') || input.starts_with(L"\\\\");
    std::wstring exact = absolute ? Canonical(input) : L"";
    for (const auto& window : AppWindows()) {
        if ((!exact.empty() && Lower(window.path) == Lower(exact)) || (exact.empty() && ((!window.title.empty() && Lower(window.title) == token) || Lower(BaseName(window.path)) == Lower(BaseName(input))))) matches.emplace(window.pid, window);
    }
    if (matches.size() > 1) Fail("Application identity is ambiguous; use the exact application window title");
    if (matches.size() == 1) return Identity(matches.begin()->second.path, input, matches.begin()->first);
    if (exact.empty() && input.find_first_of(L"\\/:") == std::wstring::npos) {
        wchar_t directory[MAX_PATH]{}; if (GetSystemDirectoryW(directory, MAX_PATH)) {
            auto name = input + (Lower(input).ends_with(L".exe") ? L"" : L".exe");
            try { exact = Canonical(std::wstring(directory) + L"\\" + name); } catch (...) {}
        }
    }
    if (exact.empty() || !Lower(exact).ends_with(L".exe")) Fail("Application was not found; use its full executable path");
    // A process that has not created its first window must not be launched twice.
    Handle processes{CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS,0)}; PROCESSENTRY32W entry{sizeof(entry)}; DWORD pending=0;
    if(processes.value!=INVALID_HANDLE_VALUE&&Process32FirstW(processes.value,&entry))do{
        if(Lower(BaseName(entry.szExeFile))==Lower(BaseName(exact))&&Lower(ProcessPath(entry.th32ProcessID))==Lower(exact)){
            if(pending&&pending!=entry.th32ProcessID)Fail("Application identity is ambiguous");pending=entry.th32ProcessID;}
    }while(Process32NextW(processes.value,&entry));
    if(pending)return Identity(exact,input,pending);
    return Identity(exact, input);
}
static DWORD VerifyApp(const JsonObject& identity) {
    auto pid = static_cast<DWORD>(Number(identity, L"pid", 1, INT32_MAX));
    if (Lower(ProcessPath(pid)) != Lower(Text(identity, L"path"))) Fail("Approved application identity changed; read fresh app state"); return pid;
}
static HWND WindowFor(DWORD pid) {
    HWND foreground = GetAncestor(GetForegroundWindow(), GA_ROOT), first = nullptr;
    for (const auto& window : AppWindows()) if (window.pid == pid) { if (window.hwnd == foreground) return foreground; if (!first) first = window.hwnd; }
    if (!first) Fail("Approved application has no capturable window"); return first;
}
static RECT WindowBounds(HWND window) {
    RECT rectangle{};
    if (FAILED(DwmGetWindowAttribute(window, DWMWA_EXTENDED_FRAME_BOUNDS, &rectangle, sizeof(rectangle))) || rectangle.right <= rectangle.left || rectangle.bottom <= rectangle.top)
        Fail("Approved window bounds are unavailable");
    return rectangle;
}
static JsonObject Rectangle(const RECT& r) {
    JsonObject value; value.Insert(L"x", N(r.left)); value.Insert(L"y", N(r.top)); value.Insert(L"width", N(r.right-r.left)); value.Insert(L"height", N(r.bottom-r.top)); return value;
}
static bool SameBounds(const RECT& a, const RECT& b) { return EqualRect(&a, &b) != FALSE; }
static RECT ReadBounds(const JsonObject& r) {
    LONG x = static_cast<LONG>(Number(r,L"x",-1000000,1000000)), y = static_cast<LONG>(Number(r,L"y",-1000000,1000000));
    return {x,y,x+static_cast<LONG>(Number(r,L"width",1,100000)),y+static_cast<LONG>(Number(r,L"height",1,100000))};
}
static DWORD InteractiveSession() {
    DWORD session = 0; if (!ProcessIdToSessionId(GetCurrentProcessId(), &session) || !session) Fail("Computer Use requires an interactive user session");
    return session;
}
static void Desktop() {
    DWORD session=InteractiveSession();
    LPWSTR data = nullptr; DWORD bytes = 0;
    if (!WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, session, WTSConnectState, &data, &bytes)) Fail("Interactive session state is unavailable");
    bool active = bytes >= sizeof(WTS_CONNECTSTATE_CLASS) && *reinterpret_cast<WTS_CONNECTSTATE_CLASS*>(data) == WTSActive; WTSFreeMemory(data);
    if (!active) Fail("The interactive session is disconnected; reconnect and unlock the desktop");
    HDESK desktop = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
    if (!desktop) {
        DWORD err = GetLastError();
        if (err == ERROR_ACCESS_DENIED || err == ERROR_BUSY) {
            Fail("Windows Secure Desktop (UAC or lock screen) is currently active; Computer Use cannot observe or control a secure desktop.");
        }
        Fail("The input desktop is unavailable; unlock the screen before using Computer Use");
    }
    Cleanup release{[&] { CloseDesktop(desktop); }}; wchar_t name[256]{}; DWORD needed = 0;
    if (!GetUserObjectInformationW(desktop, UOI_NAME, name, sizeof(name), &needed)) {
        Fail("Windows Secure Desktop (UAC or lock screen) is currently active; Computer Use cannot observe or control a secure desktop.");
    }
    auto deskName = Lower(name);
    if (deskName == L"winlogon" || deskName == L"screen-saver") {
        Fail("Windows Secure Desktop (UAC or lock screen) is currently active; Computer Use cannot observe or control a secure desktop.");
    }
    if (deskName != L"default") Fail("The desktop is locked or protected; automatic unlock is unavailable");
}
static bool IsConfirmedActionGrace(const JsonObject& args) {
    if (!args.GetNamedBoolean(L"confirmedByUser", false)) return false;
    if (!args.HasKey(L"confirmedAtMs") || args.GetNamedValue(L"confirmedAtMs").ValueType() != JsonValueType::Number) return false;
    const double at = args.GetNamedNumber(L"confirmedAtMs", 0.0);
    return std::isfinite(at) && std::fabs(Now() - at) <= 3000.0;
}
static void RestoreConfirmedForeground(HWND window) {
    if (!window || !IsWindow(window)) return;
    if (GetAncestor(GetForegroundWindow(), GA_ROOT) == window) return;
    if (IsIconic(window)) ShowWindow(window, SW_RESTORE);
    SetForegroundWindow(window);
    auto end = Clock::now() + std::chrono::milliseconds(500);
    while (GetAncestor(GetForegroundWindow(), GA_ROOT) != window && Clock::now() < end) Pause(10);
}
static void Presence(const JsonObject& args) {
    Desktop();
    if (IsConfirmedActionGrace(args)) return;
    LASTINPUTINFO info{sizeof(info),0}; if (!GetLastInputInfo(&info)) Fail("User input presence could not be determined");
    double idle = static_cast<DWORD>(GetTickCount() - info.dwTime) / 1000.0;
    double own = std::max(postedAt, args.GetNamedNumber(L"lastOwnInputAt", 0));
    double idleFloor = 1.5;
    if (args.HasKey(L"presenceIdleFloorSec") && args.GetNamedValue(L"presenceIdleFloorSec").ValueType() == JsonValueType::Number) {
        const double requested = args.GetNamedNumber(L"presenceIdleFloorSec", 1.5);
        if (std::isfinite(requested)) idleFloor = std::max(0.75, std::min(1.5, requested));
    }
    if (idleFloor < 1.5) {
        if ((GetAsyncKeyState(VK_LBUTTON) & 0x8000) || (GetAsyncKeyState(VK_RBUTTON) & 0x8000) || (GetAsyncKeyState(VK_MBUTTON) & 0x8000)) {
            Fail("The user is interacting with this computer. Wait two seconds and try again");
        }
    }
    if (idle < idleFloor && (own <= 0 || idle + 0.2 < (Now()-own)/1000)) Fail("The user is interacting with this computer. Wait two seconds and try again");
}
static void Foreground(HWND window, DWORD pid) {
    Check(); DWORD current = 0; HWND front = GetAncestor(GetForegroundWindow(), GA_ROOT); GetWindowThreadProcessId(front, &current);
    if (front != window || current != pid) Fail("Approved application lost keyboard focus; read fresh app state");
}
static JsonObject Activate(const JsonObject& args) {
    Desktop(); if (args.GetNamedBoolean(L"inputAction",false)) Presence(args);
    auto identity = args.GetNamedObject(L"app"); DWORD pid = 0;
    if (identity.HasKey(L"pid")) pid = VerifyApp(identity);
    else {
        auto path = Canonical(Text(identity,L"path")); if (path != Text(identity,L"path")) Fail("Application changed after approval");
        SHELLEXECUTEINFOW info{sizeof(info)}; info.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_FLAG_NO_UI; info.lpFile = path.c_str(); info.nShow = SW_SHOWNORMAL;
        if (!ShellExecuteExW(&info)) Fail("Approved application could not be opened"); Handle process{info.hProcess};
        auto end = Clock::now()+std::chrono::seconds(5);
        do { for (const auto& window : AppWindows()) if (Lower(window.path) == Lower(path)) { if (pid && pid != window.pid) Fail("Started application identity is ambiguous"); pid=window.pid; }
            if (pid) break; Pause(20);
        } while (Clock::now()<end);
        if (!pid) Fail("Approved application did not create a window before its deadline");
    }
    HWND window = WindowFor(pid); if (IsIconic(window)) ShowWindow(window,SW_RESTORE);
    SetForegroundWindow(window);
    auto end=Clock::now()+std::chrono::seconds(2);
    while (GetAncestor(GetForegroundWindow(),GA_ROOT)!=window && Clock::now()<end) Pause(10);
    Foreground(window,pid); return Identity(ProcessPath(pid),Text(identity,L"input"),pid);
}

static std::wstring Clean(std::wstring text) {
    if (text.size()>4096) text.resize(4096);
    for(auto& c:text) if(c==L'\r'||c==L'\n') c=L' '; return text;
}
static std::wstring Property(IUIAutomationElement* element, HRESULT (STDMETHODCALLTYPE IUIAutomationElement::*getter)(BSTR*)) {
    Check(); BString text; if (FAILED((element->*getter)(&text.value)) || !text.value) return {}; return Clean({text.value,SysStringLen(text.value)});
}
template<typename T> static com_ptr<T> Pattern(IUIAutomationElement* element, PATTERNID id) {
    Check(); com_ptr<IUnknown> value; if(FAILED(element->GetCurrentPattern(id,value.put()))||!value) return {};
    return value.try_as<T>();
}
static std::wstring RuntimeId(IUIAutomationElement* element) {
    SAFEARRAY* array=nullptr; if(FAILED(element->GetRuntimeId(&array))||!array) return {};
    Cleanup release{[&]{SafeArrayDestroy(array);}}; LONG first=0,last=-1;
    if(SafeArrayGetDim(array)!=1||FAILED(SafeArrayGetLBound(array,1,&first))||FAILED(SafeArrayGetUBound(array,1,&last))||last-first>63) return {};
    std::wstring output;
    for(LONG index=first;index<=last;index++){LONG part=0;if(FAILED(SafeArrayGetElement(array,&index,&part)))return {};output+=L":"+std::to_wstring(part);}
    return output;
}
static JsonObject Describe(IUIAutomationElement* element,const std::wstring& path,int depth) {
    JsonObject value; value.Insert(L"path",S(path));value.Insert(L"depth",N(depth));
    auto name=Property(element,&IUIAutomationElement::get_CurrentName), role=Property(element,&IUIAutomationElement::get_CurrentLocalizedControlType);
    value.Insert(L"title",S(name));value.Insert(L"name",S(name));value.Insert(L"role",S(role));value.Insert(L"roleDescription",S(role));
    auto runtime=RuntimeId(element); auto id=Property(element,&IUIAutomationElement::get_CurrentAutomationId);
    if(id.size()>3000)id.resize(3000);value.Insert(L"identifier",S(id+L" [uia"+runtime+L"]"));
    BOOL enabled=FALSE,focused=FALSE,password=TRUE;
    if(SUCCEEDED(element->get_CurrentIsEnabled(&enabled)))value.Insert(L"enabled",B(enabled!=FALSE));
    if(SUCCEEDED(element->get_CurrentHasKeyboardFocus(&focused)))value.Insert(L"focused",B(focused!=FALSE));
    element->get_CurrentIsPassword(&password);
    auto writable=Pattern<IUIAutomationValuePattern>(element,UIA_ValuePatternId); BOOL readonly=TRUE;
    if(writable)writable->get_CurrentIsReadOnly(&readonly);
    value.Insert(L"settable",B(writable&&readonly==FALSE));
    if(writable&&!password){BString raw;if(SUCCEEDED(writable->get_CurrentValue(&raw.value))&&raw.value)value.Insert(L"value",S(Clean({raw.value,SysStringLen(raw.value)})));}
    if(password)value.Insert(L"subrole",S(L"password"));
    JsonArray actions;
    auto add=[&](const wchar_t* raw,const wchar_t* label){JsonObject action;action.Insert(L"raw",S(raw));action.Insert(L"description",S(label));actions.Append(action);};
    if(Pattern<IUIAutomationInvokePattern>(element,UIA_InvokePatternId))add(L"Invoke",L"Invoke");
    if(Pattern<IUIAutomationTogglePattern>(element,UIA_TogglePatternId))add(L"Toggle",L"Toggle");
    if(Pattern<IUIAutomationExpandCollapsePattern>(element,UIA_ExpandCollapsePatternId)){add(L"Expand",L"Expand");add(L"Collapse",L"Collapse");}
    if(Pattern<IUIAutomationSelectionItemPattern>(element,UIA_SelectionItemPatternId))add(L"Select",L"Select");
    value.Insert(L"actions",actions);RECT bounds{};if(SUCCEEDED(element->get_CurrentBoundingRectangle(&bounds))&&bounds.right>bounds.left&&bounds.bottom>bounds.top)value.Insert(L"bounds",Rectangle(bounds));return value;
}
static void Walk(IUIAutomationTreeWalker* walker,IUIAutomationElement* element,const std::wstring& path,int depth,int nativeDepth,JsonArray& rows,size_t& text,size_t& visited) {
    Check();if(rows.Size()>=500||depth>8||nativeDepth>32||text>50000||++visited>2000)return;
    auto row=Describe(element,path,depth);com_ptr<IUIAutomationElement> child;
    walker->GetFirstChildElement(element,child.put());
    CONTROLTYPEID type=0;element->get_CurrentControlType(&type);
    // Native paths retain every UIA edge. Empty single-child layout containers
    // do not consume the separate semantic depth budget for usable controls.
    if(nativeDepth>0&&child&&(type==UIA_GroupControlTypeId||type==UIA_PaneControlTypeId)&&Text(row,L"title",4096,true).empty()
        &&Text(row,L"value",4096,true).empty()&&row.GetNamedArray(L"actions").Size()==0&&!row.GetNamedBoolean(L"focused",false)){
        com_ptr<IUIAutomationElement> sibling;
        if(SUCCEEDED(walker->GetNextSiblingElement(child.get(),sibling.put()))&&!sibling){Walk(walker,child.get(),path+L".0",depth,nativeDepth+1,rows,text,visited);return;}
    }
    text+=row.Stringify().size();row.Insert(L"index",S(std::to_wstring(rows.Size())));rows.Append(row);size_t sibling=0;
    while(child&&rows.Size()<500&&text<=50000&&visited<2000){Walk(walker,child.get(),path+L"."+std::to_wstring(sibling++),depth+1,nativeDepth+1,rows,text,visited);com_ptr<IUIAutomationElement> next;
        if(FAILED(walker->GetNextSiblingElement(child.get(),next.put())))break;child=std::move(next);}
}
static com_ptr<IUIAutomationElement> Element(IUIAutomation* automation,HWND window,const JsonObject& expected,bool checkValue) {
    auto path=Text(expected,L"path",256);if(!path.starts_with(L"w0"))Fail("Element belongs to another window");
    com_ptr<IUIAutomationElement> element;Require(automation->ElementFromHandle(window,element.put()),"Approved accessibility root is unavailable");
    com_ptr<IUIAutomationTreeWalker> walker;Require(automation->get_ControlViewWalker(walker.put()),"Accessibility walker is unavailable");
    size_t offset=2,depth=0;
    while(offset<path.size()){if(path[offset++]!=L'.'||++depth>32)Fail("Invalid accessibility path");size_t end=path.find(L'.',offset);auto token=path.substr(offset,end-offset);
        if(token.empty()||token.size()>4||token.find_first_not_of(L"0123456789")!=std::wstring::npos)Fail("Invalid accessibility path");
        int index=std::stoi(token);if(index>1024)Fail("Accessibility path exceeds its limit");com_ptr<IUIAutomationElement> child;
        Require(walker->GetFirstChildElement(element.get(),child.put()),"Element path changed; read fresh app state");
        for(int i=0;i<index&&child;i++){com_ptr<IUIAutomationElement> next;Require(walker->GetNextSiblingElement(child.get(),next.put()),"Element path changed");child=std::move(next);}
        if(!child)Fail("Element path is unavailable; read fresh app state");element=std::move(child);offset=end==std::wstring::npos?path.size():end;}
    auto fresh=Describe(element.get(),path,0);
    if(RuntimeId(element.get()).empty())Fail("Element has no stable native identity; use a fresh screenshot coordinate instead");
    for(auto key:{L"role",L"subrole",L"title",L"identifier"})if(Text(fresh,key,4096,true)!=Text(expected,key,4096,true))Fail("Element identity changed; read fresh app state");
    if(checkValue&&Text(fresh,L"value",4096,true)!=Text(expected,L"value",4096,true))Fail("Element value changed; read fresh app state");
    if(!fresh.GetNamedBoolean(L"enabled",false))Fail("The requested element is disabled");return element;
}

static std::string Base64(const BYTE* bytes,DWORD length) {
    DWORD size=0; if(!CryptBinaryToStringA(bytes,length,CRYPT_STRING_BASE64|CRYPT_STRING_NOCRLF,nullptr,&size))Fail("Capture encoding failed");
    std::string result(size,'\0');if(!CryptBinaryToStringA(bytes,length,CRYPT_STRING_BASE64|CRYPT_STRING_NOCRLF,result.data(),&size))Fail("Capture encoding failed");
    while(!result.empty()&&result.back()=='\0')result.pop_back();return result;
}
struct CaptureDevices { com_ptr<ID3D11Device> d3d; com_ptr<ID3D11DeviceContext> context; IDirect3DDevice device{nullptr}; };
static CaptureDevices MakeCaptureDevices() {
    CaptureDevices devices;
    Require(D3D11CreateDevice(nullptr,D3D_DRIVER_TYPE_HARDWARE,nullptr,D3D11_CREATE_DEVICE_BGRA_SUPPORT,nullptr,0,D3D11_SDK_VERSION,devices.d3d.put(),nullptr,devices.context.put()),"Window capture device is unavailable");
    auto dxgi=devices.d3d.as<IDXGIDevice>();com_ptr<IInspectable> inspectable;
    Require(CreateDirect3D11DeviceFromDXGIDevice(dxgi.get(),inspectable.put()),"Window capture device interop failed");
    devices.device=inspectable.as<IDirect3DDevice>();return devices;
}
struct FrameBytes { std::vector<BYTE> pixels; UINT width=0; UINT height=0; };
// Runs one WGC capture for an item and copies the guarded content crop into a
// contiguous BGRA buffer. The guard sees the frame content size before any
// pixel is published and may fail the whole operation.
static FrameBytes AcquireFrame(const CaptureDevices& devices,const GraphicsCaptureItem& item,const std::function<void(winrt::Windows::Graphics::SizeInt32)>& guard,const char* timeoutMessage="Approved window did not produce a capture frame") {
    auto pool=Direct3D11CaptureFramePool::CreateFreeThreaded(devices.device,DirectXPixelFormat::B8G8R8A8UIntNormalized,2,item.Size());
    auto session=pool.CreateCaptureSession(item);Cleanup release{[&]{session.Close();pool.Close();}};
    if(winrt::Windows::Foundation::Metadata::ApiInformation::IsPropertyPresent(L"Windows.Graphics.Capture.GraphicsCaptureSession",L"IsCursorCaptureEnabled"))session.IsCursorCaptureEnabled(false);
    session.StartCapture();Direct3D11CaptureFrame frame{nullptr};auto end=Clock::now()+std::chrono::seconds(3);
    while(!(frame=pool.TryGetNextFrame())){if(Clock::now()>=end)Fail(timeoutMessage);Pause(10);}
    Cleanup closeFrame{[&]{frame.Close();}};auto content=frame.ContentSize();guard(content);
    auto access=frame.Surface().as<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess>();com_ptr<ID3D11Texture2D> texture;
    Require(access->GetInterface(__uuidof(ID3D11Texture2D),texture.put_void()),"Window frame texture is unavailable");
    D3D11_TEXTURE2D_DESC descriptor{};texture->GetDesc(&descriptor);descriptor.Usage=D3D11_USAGE_STAGING;descriptor.BindFlags=0;descriptor.MiscFlags=0;descriptor.CPUAccessFlags=D3D11_CPU_ACCESS_READ;
    com_ptr<ID3D11Texture2D> staging;Require(devices.d3d->CreateTexture2D(&descriptor,nullptr,staging.put()),"Window frame allocation failed");devices.context->CopyResource(staging.get(),texture.get());
    D3D11_MAPPED_SUBRESOURCE mapped{};Require(devices.context->Map(staging.get(),0,D3D11_MAP_READ,0,&mapped),"Window frame could not be read");Cleanup unmap{[&]{devices.context->Unmap(staging.get(),0);}};
    FrameBytes bytes;bytes.width=static_cast<UINT>(content.Width);bytes.height=static_cast<UINT>(content.Height);
    bytes.pixels.resize(static_cast<size_t>(bytes.width)*bytes.height*4);auto source=static_cast<const BYTE*>(mapped.pData);
    for(UINT row=0;row<bytes.height;row++)std::memcpy(bytes.pixels.data()+static_cast<size_t>(row)*bytes.width*4,source+static_cast<size_t>(row)*mapped.RowPitch,static_cast<size_t>(bytes.width)*4);
    return bytes;
}
static std::string ComputeLumaGridBGRA(const FrameBytes& frame) {
    if (!frame.width || !frame.height || frame.pixels.size() < static_cast<size_t>(frame.width) * frame.height * 4) return {};
    BYTE grid[32 * 18]{};
    const size_t width = frame.width;
    const size_t height = frame.height;
    const size_t stride = width * 4;
    const BYTE* base = frame.pixels.data();
    for (size_t gy = 0; gy < 18; gy++) {
        const size_t y0 = (gy * height) / 18;
        size_t y1 = ((gy + 1) * height) / 18;
        if (y1 <= y0) y1 = y0 + 1 <= height ? y0 + 1 : height;
        const size_t stepY = (y1 - y0) > 8 ? (y1 - y0) / 8 : 1;
        for (size_t gx = 0; gx < 32; gx++) {
            const size_t x0 = (gx * width) / 32;
            size_t x1 = ((gx + 1) * width) / 32;
            if (x1 <= x0) x1 = x0 + 1 <= width ? x0 + 1 : width;
            const size_t stepX = (x1 - x0) > 8 ? (x1 - x0) / 8 : 1;
            uint64_t sum = 0;
            uint64_t count = 0;
            for (size_t y = y0; y < y1; y += stepY) {
                const BYTE* row = base + y * stride;
                for (size_t x = x0; x < x1; x += stepX) {
                    const BYTE* px = row + x * 4;
                    sum += static_cast<uint64_t>((77u * px[2] + 150u * px[1] + 29u * px[0]) >> 8);
                    count++;
                }
            }
            grid[gy * 32 + gx] = count > 0 ? static_cast<BYTE>(sum / count) : 0;
        }
    }
    return Base64(grid, static_cast<DWORD>(sizeof(grid)));
}
static CaptureOptions CaptureOptionsFromArgs(const JsonObject& args) {
    CaptureOptions opts;
    if (args.HasKey(L"imageDetail") && args.GetNamedValue(L"imageDetail").ValueType() == JsonValueType::String) {
        auto detail = Text(args, L"imageDetail");
        if (detail == L"fast") {
            opts.maxDimension = FastObservationMaxDimension;
            opts.jpegQuality = FastObservationJpegQuality;
        } else if (detail == L"original") {
            opts.maxDimension = OriginalObservationMaxDimension;
            opts.jpegQuality = OriginalObservationJpegQuality;
        } else if (detail == L"standard") {
            opts.maxDimension = DefaultObservationMaxDimension;
            opts.jpegQuality = ObservationJpegQuality;
        }
    }
    if (args.HasKey(L"maxDimension") && args.GetNamedValue(L"maxDimension").ValueType() == JsonValueType::Number) {
        opts.maxDimension = Number(args, L"maxDimension", 64.0, 4096.0);
    }
    if (args.HasKey(L"jpegQuality") && args.GetNamedValue(L"jpegQuality").ValueType() == JsonValueType::Number) {
        opts.jpegQuality = static_cast<float>(Number(args, L"jpegQuality", 0.2, 1.0));
    }
    if (args.HasKey(L"cropFraction") && args.GetNamedValue(L"cropFraction").ValueType() == JsonValueType::Object) {
        auto crop = args.GetNamedObject(L"cropFraction");
        double x = Number(crop, L"x", 0.0, 1.0);
        double y = Number(crop, L"y", 0.0, 1.0);
        double w = Number(crop, L"width", 0.001, 1.0);
        double h = Number(crop, L"height", 0.001, 1.0);
        if (x + w > 1.0005 || y + h > 1.0005) Fail("Crop region extends outside the captured surface");
        opts.hasCrop = true;
        opts.cropX = x;
        opts.cropY = y;
        opts.cropW = std::min(w, 1.0 - x);
        opts.cropH = std::min(h, 1.0 - y);
    }
    return opts;
}
// Scales (and optionally crops) to the observation long-edge budget and encodes one lossy JPEG frame.
static JsonObject ScaleAndEncode(const FrameBytes& frame, const CaptureOptions& options, RECT* appliedCropPixels = nullptr) {
    auto lumaGrid = ComputeLumaGridBGRA(frame);
    auto factory=create_instance<IWICImagingFactory>(CLSID_WICImagingFactory);com_ptr<IWICBitmap> bitmap;
    Require(factory->CreateBitmapFromMemory(frame.width,frame.height,GUID_WICPixelFormat32bppBGRA,static_cast<UINT>(static_cast<size_t>(frame.width)*4),static_cast<UINT>(static_cast<size_t>(frame.width)*frame.height*4),const_cast<BYTE*>(frame.pixels.data()),bitmap.put()),"Window bitmap encoding failed");
    com_ptr<IWICBitmapSource> source=bitmap.as<IWICBitmapSource>();
    UINT srcW = frame.width, srcH = frame.height;
    com_ptr<IWICBitmapClipper> clipper;
    if (options.hasCrop) {
        UINT cx = static_cast<UINT>(std::min(static_cast<double>(frame.width > 0 ? frame.width - 1 : 0), std::floor(options.cropX * frame.width)));
        UINT cy = static_cast<UINT>(std::min(static_cast<double>(frame.height > 0 ? frame.height - 1 : 0), std::floor(options.cropY * frame.height)));
        UINT cw = static_cast<UINT>(std::max(1.0, std::round(options.cropW * frame.width)));
        UINT ch = static_cast<UINT>(std::max(1.0, std::round(options.cropH * frame.height)));
        if (cx + cw > frame.width) cw = frame.width - cx;
        if (cy + ch > frame.height) ch = frame.height - cy;
        WICRect clipRect{ static_cast<INT>(cx), static_cast<INT>(cy), static_cast<INT>(cw), static_cast<INT>(ch) };
        Require(factory->CreateBitmapClipper(clipper.put()), "Window image clipper is unavailable");
        Require(clipper->Initialize(bitmap.get(), &clipRect), "Window image clipping failed");
        source = clipper.as<IWICBitmapSource>();
        srcW = cw;
        srcH = ch;
        if (appliedCropPixels) {
            appliedCropPixels->left = static_cast<LONG>(cx);
            appliedCropPixels->top = static_cast<LONG>(cy);
            appliedCropPixels->right = static_cast<LONG>(cx + cw);
            appliedCropPixels->bottom = static_cast<LONG>(cy + ch);
        }
    } else if (appliedCropPixels) {
        appliedCropPixels->left = 0;
        appliedCropPixels->top = 0;
        appliedCropPixels->right = static_cast<LONG>(frame.width);
        appliedCropPixels->bottom = static_cast<LONG>(frame.height);
    }
    double scale=std::min(1.0,options.maxDimension/std::max(srcW,srcH));UINT width=static_cast<UINT>(std::max(1L,std::lround(srcW*scale))),height=static_cast<UINT>(std::max(1L,std::lround(srcH*scale)));
    com_ptr<IWICBitmapScaler> scaler;
    if(scale<1){Require(factory->CreateBitmapScaler(scaler.put()),"Window image scaler is unavailable");Require(scaler->Initialize(source.get(),width,height,WICBitmapInterpolationModeFant),"Window image scaling failed");source=scaler.as<IWICBitmapSource>();}
    com_ptr<IStream> stream;Require(CreateStreamOnHGlobal(nullptr,TRUE,stream.put()),"Window image buffer failed");com_ptr<IWICBitmapEncoder> encoder;
    Require(factory->CreateEncoder(GUID_ContainerFormatJpeg,nullptr,encoder.put()),"JPEG encoder is unavailable");Require(encoder->Initialize(stream.get(),WICBitmapEncoderNoCache),"JPEG initialization failed");
    com_ptr<IWICBitmapFrameEncode> image;com_ptr<IPropertyBag2> optionsBag;
    Require(encoder->CreateNewFrame(image.put(),optionsBag.put()),"JPEG frame creation failed");
    PROPBAG2 qualityKey{};qualityKey.pstrName=const_cast<LPWSTR>(L"ImageQuality");
    VARIANT quality;VariantInit(&quality);quality.vt=VT_R4;quality.fltVal=options.jpegQuality;
    Require(optionsBag->Write(1,&qualityKey,&quality),"JPEG quality option failed");
    Require(image->Initialize(optionsBag.get()),"JPEG frame initialization failed");
    Require(image->SetSize(width,height),"JPEG dimensions failed");auto format=GUID_WICPixelFormat24bppBGR;Require(image->SetPixelFormat(&format),"JPEG format failed");
    Require(image->WriteSource(source.get(),nullptr),"JPEG frame encoding failed");Require(image->Commit(),"JPEG frame commit failed");Require(encoder->Commit(),"JPEG commit failed");
    STATSTG stat{};Require(stream->Stat(&stat,STATFLAG_NONAME),"JPEG size is unavailable");if(!stat.cbSize.QuadPart||stat.cbSize.QuadPart>15*1024*1024)Fail("Window capture exceeds its byte limit");
    HGLOBAL memory=nullptr;Require(GetHGlobalFromStream(stream.get(),&memory),"JPEG buffer is unavailable");auto bytes=static_cast<const BYTE*>(GlobalLock(memory));if(!bytes)Fail("JPEG buffer is unavailable");
    Cleanup unlock{[&]{GlobalUnlock(memory);}};JsonObject result;result.Insert(L"data",S(to_hstring(Base64(bytes,static_cast<DWORD>(stat.cbSize.QuadPart)))));
    result.Insert(L"mimeType",S(L"image/jpeg"));result.Insert(L"width",N(width));result.Insert(L"height",N(height));
    if (!lumaGrid.empty()) result.Insert(L"lumaGrid", S(to_hstring(lumaGrid)));
    return result;
}
static JsonObject Capture(HWND window,const RECT& bounds,const CaptureOptions& options) {
    Desktop();if(!GraphicsCaptureSession::IsSupported())Fail("Windows Graphics Capture is unavailable");
    auto interop=get_activation_factory<GraphicsCaptureItem,IGraphicsCaptureItemInterop>();GraphicsCaptureItem item{nullptr};
    Require(interop->CreateForWindow(window,guid_of<GraphicsCaptureItem>(),put_abi(item)),"Approved window capture is unavailable");
    auto size=item.Size();if(size.Width!=bounds.right-bounds.left||size.Height!=bounds.bottom-bounds.top||size.Width<1||size.Height<1||size.Width>16384||size.Height>16384||static_cast<int64_t>(size.Width)*size.Height>16000000)
        Fail("Approved window capture geometry changed; read fresh app state");
    auto devices=MakeCaptureDevices();
    // Fractional DPI can leave one undefined edge pixel in the allocated WGC
    // surface. Keep the exact window guard, and publish only the valid crop.
    auto pixels=AcquireFrame(devices,item,[&](winrt::Windows::Graphics::SizeInt32 content){
        if(!SameBounds(bounds,WindowBounds(window))||content.Width<1||content.Height<1||content.Width>size.Width||content.Height>size.Height||size.Width-content.Width>1||size.Height-content.Height>1)
            throw std::runtime_error("Approved window resized during capture: expected "+std::to_string(size.Width)+"x"+std::to_string(size.Height)+", received "+std::to_string(content.Width)+"x"+std::to_string(content.Height));});
    RECT appliedCrop{};
    auto image=ScaleAndEncode(pixels,options,&appliedCrop);
    image.Insert(L"bounds",Rectangle({bounds.left+appliedCrop.left,bounds.top+appliedCrop.top,bounds.left+appliedCrop.right,bounds.top+appliedCrop.bottom}));return image;
}
static JsonObject State(const JsonObject& args) {
    Desktop();auto identity=args.GetNamedObject(L"app");DWORD pid=VerifyApp(identity);HWND window=WindowFor(pid);RECT bounds=WindowBounds(window);
    auto processPath = ProcessPath(pid);
    auto title = WindowTitle(window);
    if (IsPrivacyProtectedExe(processPath) || IsPrivateBrowserWindowTitle(title, processPath)) {
        Fail("Computer Use is blocked from observing this protected window for privacy and security reasons.");
    }
    auto automation=create_instance<IUIAutomation>(CLSID_CUIAutomation);com_ptr<IUIAutomationElement> root;Require(automation->ElementFromHandle(window,root.put()),"Approved accessibility root is unavailable");
    com_ptr<IUIAutomationTreeWalker> walker;Require(automation->get_ControlViewWalker(walker.put()),"Accessibility walker is unavailable");
    JsonArray rows;size_t budget=0,visited=0;Walk(walker.get(),root.get(),L"w0",0,0,rows,budget,visited);auto image=Capture(window,bounds,CaptureOptionsFromArgs(args));
    VerifyApp(identity);if(window!=WindowFor(pid)||!SameBounds(bounds,WindowBounds(window)))Fail("Approved window moved during capture; request fresh state");
    auto appObj = Identity(processPath, Text(identity, L"input"), pid);
    if (!title.empty()) appObj.Insert(L"windowTitle", S(title));
    JsonObject value;value.Insert(L"app",appObj);value.Insert(L"windowId",N(static_cast<double>(reinterpret_cast<UINT_PTR>(window))));
    if (!title.empty()) value.Insert(L"windowTitle", S(title));
    value.Insert(L"bounds",Rectangle(bounds));value.Insert(L"elements",rows);value.Insert(L"screenshot",image);return value;
}

static void Send(std::vector<INPUT>& inputs,bool cleanup=false,UINT* accepted=nullptr) {
    if(!cleanup)Check();UINT count=SendInput(static_cast<UINT>(inputs.size()),inputs.data(),sizeof(INPUT));if(accepted)*accepted=count;postedAt=Now();
    if(count!=inputs.size()&&!cleanup)Fail("Native input was only partially accepted or blocked by desktop/UIPI restrictions; it was not retried");
}
static INPUT Key(WORD key,DWORD flags=0,WORD unicode=0,HKL layout=nullptr) {
    INPUT input{};input.type=INPUT_KEYBOARD;input.ki.dwFlags=flags;input.ki.dwExtraInfo=0x4b435541;
    if(flags&KEYEVENTF_UNICODE)input.ki.wScan=unicode;
    else{
        UINT scan=MapVirtualKeyExW(key,MAPVK_VK_TO_VSC_EX,layout?layout:GetKeyboardLayout(0));
        if(!scan)Fail("The requested key has no native scan code in the target keyboard layout");
        input.ki.wScan=static_cast<WORD>(scan&0xff);input.ki.dwFlags|=KEYEVENTF_SCANCODE;
        if((scan&0xff00)==0xe000)input.ki.dwFlags|=KEYEVENTF_EXTENDEDKEY;
    }
    return input;
}
static void ReleaseKeys(const std::vector<INPUT>& events,UINT accepted) {
    auto releases = PendingKeyReleases(events, accepted);
    if (!releases.empty()) Send(releases, true);
}
static INPUT Pointer(POINT point,DWORD flags,DWORD data=0) {
    int x=GetSystemMetrics(SM_XVIRTUALSCREEN),y=GetSystemMetrics(SM_YVIRTUALSCREEN),w=GetSystemMetrics(SM_CXVIRTUALSCREEN),h=GetSystemMetrics(SM_CYVIRTUALSCREEN);
    if(w<2||h<2||point.x<x||point.y<y||point.x>=x+w||point.y>=y+h)Fail("Input point is outside the virtual screen");
    INPUT input{};input.type=INPUT_MOUSE;input.mi.dx=static_cast<LONG>(std::llround((point.x-x)*65535.0/(w-1)));input.mi.dy=static_cast<LONG>(std::llround((point.y-y)*65535.0/(h-1)));
    input.mi.dwFlags=flags|MOUSEEVENTF_ABSOLUTE|MOUSEEVENTF_VIRTUALDESK;input.mi.mouseData=data;input.mi.dwExtraInfo=0x4b435541;return input;
}
static POINT Point(const JsonObject& value,const RECT& window) {
    double x=Number(value,L"x",window.left,window.right),y=Number(value,L"y",window.top,window.bottom);
    if(x>=window.right||y>=window.bottom)Fail("Input point is outside the approved window");
    POINT p{static_cast<LONG>(std::floor(x)),static_cast<LONG>(std::floor(y))};
    if(!PtInRect(&window,p))Fail("Input point is outside the approved window");return p;
}
static void PointerTarget(HWND window,DWORD pid,POINT point) {
    Foreground(window,pid);HWND target=GetAncestor(WindowFromPoint(point),GA_ROOT);
    if(target!=window)Fail("Another window covers the requested point; read fresh app state");
}
static void GuardNoMouseHeld() {
    for(int key:{VK_LBUTTON,VK_RBUTTON,VK_MBUTTON,VK_XBUTTON1,VK_XBUTTON2})if(GetAsyncKeyState(key)&0x8000)Fail("A mouse button is already held; leave physical input untouched");
}
static void MouseButtons(const std::wstring& button,DWORD& down,DWORD& up) {
    down=MOUSEEVENTF_LEFTDOWN;up=MOUSEEVENTF_LEFTUP;
    if(button==L"right"){down=MOUSEEVENTF_RIGHTDOWN;up=MOUSEEVENTF_RIGHTUP;}else if(button==L"middle"){down=MOUSEEVENTF_MIDDLEDOWN;up=MOUSEEVENTF_MIDDLEUP;}else if(button!=L"left")Fail("Unsupported mouse button");
}
struct PointerPacing {
    int moveSteps;
    int moveShortSteps;
    int moveStepDelayMs;
    int dragSteps;
    int dragStepDelayMs;
    int settleDelayMs;
};
static PointerPacing PointerPacingFromArgs(const JsonObject& args) {
    std::wstring speed = L"fast";
    if (args.HasKey(L"pointerSpeed")) {
        auto value = args.GetNamedValue(L"pointerSpeed", JsonValue::CreateNullValue());
        if (value.ValueType() == JsonValueType::String) {
            speed = value.GetString().c_str();
            for (auto& ch : speed) ch = static_cast<wchar_t>(towlower(ch));
        }
    }
    if (speed == L"slow") return PointerPacing{ 16, 6, 28, 24, 35, 180 };
    if (speed == L"medium") return PointerPacing{ 8, 3, 18, 16, 22, 140 };
    return PointerPacing{ 0, 0, 0, 10, 15, 120 };
}
static void MovePointerSmooth(const std::function<void()>& verify, POINT target, const PointerPacing& pacing) {
    if (pacing.moveSteps <= 0) return;
    POINT start{};
    if (!GetCursorPos(&start)) return;
    int vx = GetSystemMetrics(SM_XVIRTUALSCREEN), vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
    int vw = GetSystemMetrics(SM_CXVIRTUALSCREEN), vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
    if (vw < 2 || vh < 2) return;
    if (start.x < vx || start.y < vy || start.x >= vx + vw || start.y >= vy + vh) return;
    double dx = static_cast<double>(target.x - start.x), dy = static_cast<double>(target.y - start.y);
    double dist = std::hypot(dx, dy);
    if (dist <= 1.0) return;
    int steps = dist < 40.0 ? pacing.moveShortSteps : pacing.moveSteps;
    for (int step = 1; step < steps; step++) {
        Check();
        if (verify) verify();
        double fraction = static_cast<double>(step) / static_cast<double>(steps);
        POINT point{
            start.x + static_cast<LONG>(std::lround(dx * fraction)),
            start.y + static_cast<LONG>(std::lround(dy * fraction)),
        };
        std::vector<INPUT> move{ Pointer(point, MOUSEEVENTF_MOVE) };
        Send(move);
        Pause(pacing.moveStepDelayMs);
    }
}
static std::vector<uint8_t> SampleFastLumaGrid(const RECT* region) {
    constexpr int W = 16;
    constexpr int H = 9;
    std::vector<uint8_t> grid;
    RECT rect{};
    if (region && region->right > region->left && region->bottom > region->top) {
        rect = *region;
    } else {
        rect.left = GetSystemMetrics(SM_XVIRTUALSCREEN);
        rect.top = GetSystemMetrics(SM_YVIRTUALSCREEN);
        rect.right = rect.left + GetSystemMetrics(SM_CXVIRTUALSCREEN);
        rect.bottom = rect.top + GetSystemMetrics(SM_CYVIRTUALSCREEN);
    }
    int srcW = rect.right - rect.left;
    int srcH = rect.bottom - rect.top;
    if (srcW < 2 || srcH < 2) return grid;
    HDC screenDc = GetDC(nullptr);
    if (!screenDc) return grid;
    Cleanup releaseScreen{[&] { ReleaseDC(nullptr, screenDc); }};
    HDC memDc = CreateCompatibleDC(screenDc);
    if (!memDc) return grid;
    Cleanup deleteMem{[&] { DeleteDC(memDc); }};
    BITMAPINFO bmi{};
    bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bmi.bmiHeader.biWidth = W;
    bmi.bmiHeader.biHeight = -H;
    bmi.bmiHeader.biPlanes = 1;
    bmi.bmiHeader.biBitCount = 32;
    bmi.bmiHeader.biCompression = BI_RGB;
    void* bits = nullptr;
    HBITMAP dib = CreateDIBSection(memDc, &bmi, DIB_RGB_COLORS, &bits, nullptr, 0);
    if (!dib || !bits) {
        if (dib) DeleteObject(dib);
        return grid;
    }
    Cleanup deleteDib{[&] { DeleteObject(dib); }};
    HGDIOBJ oldObj = SelectObject(memDc, dib);
    Cleanup restoreObj{[&] { SelectObject(memDc, oldObj); }};
    SetStretchBltMode(memDc, COLORONCOLOR);
    if (!StretchBlt(memDc, 0, 0, W, H, screenDc, rect.left, rect.top, srcW, srcH, SRCCOPY)) return grid;
    const auto* px = static_cast<const uint8_t*>(bits);
    grid.resize(static_cast<size_t>(W * H));
    for (int i = 0; i < W * H; i++) {
        uint32_t b = px[i * 4];
        uint32_t g = px[i * 4 + 1];
        uint32_t r = px[i * 4 + 2];
        grid[static_cast<size_t>(i)] = static_cast<uint8_t>((77u * r + 150u * g + 29u * b) >> 8);
    }
    return grid;
}

static bool FastLumaChanged(const std::vector<uint8_t>& before, const std::vector<uint8_t>& after) {
    if (before.empty() || before.size() != after.size()) return false;
    size_t changed = 0;
    for (size_t i = 0; i < before.size(); i++) {
        int diff = static_cast<int>(before[i]) - static_cast<int>(after[i]);
        if (diff < 0) diff = -diff;
        if (diff >= 10) changed++;
    }
    return changed * 100 >= before.size() * 2;
}

static void SettleAfterAction(const RECT* region, const std::vector<uint8_t>& beforeGrid, HWND beforeForeground, const PointerPacing& pacing) {
    if (pacing.settleDelayMs > 120 || beforeGrid.empty()) {
        Pause(pacing.settleDelayMs);
        return;
    }
    // Fast mode: guarantee 30ms minimum delivery buffer, then return early as soon
    // as pixels or foreground focus change, capped at pacing.settleDelayMs (120ms).
    constexpr int MinSettleMs = 30;
    constexpr int PollStepMs = 15;
    int elapsed = 0;
    int firstWait = std::min(MinSettleMs, pacing.settleDelayMs);
    if (firstWait > 0) {
        Pause(firstWait);
        elapsed += firstWait;
    }
    while (elapsed < pacing.settleDelayMs) {
        Check();
        if (beforeForeground && GetForegroundWindow() != beforeForeground) return;
        auto current = SampleFastLumaGrid(region);
        if (FastLumaChanged(beforeGrid, current)) return;
        int step = std::min(PollStepMs, pacing.settleDelayMs - elapsed);
        Pause(step);
        elapsed += step;
    }
}

static void MouseClicks(const std::function<void()>& verify,POINT point,const std::wstring& button,int count,const PointerPacing& pacing,double durationSeconds=0.0) {
    DWORD down,up;MouseButtons(button,down,up);
    MovePointerSmooth(verify,point,pacing);
    int betweenClicksMs = (pacing.settleDelayMs <= 120 && count == 1) ? 15 : 50;
    int holdMs = durationSeconds > 0.0 ? static_cast<int>(std::llround(durationSeconds * 1000.0)) : 0;
    for(int i=0;i<count;i++){
        verify();
        if (holdMs > 0) {
            UINT accepted = 0;
            bool released = false;
            Cleanup cleanup{[&]{
                if (!released && accepted >= 2) {
                    std::vector<INPUT> release{Pointer(point, up)};
                    Send(release, true);
                }
            }};
            std::vector<INPUT> pressEvents{Pointer(point, MOUSEEVENTF_MOVE), Pointer(point, down)};
            Send(pressEvents, false, &accepted);
            Pause(holdMs);
            std::vector<INPUT> releaseEvents{Pointer(point, up)};
            Send(releaseEvents);
            released = true;
        } else {
            UINT accepted=0;std::vector<INPUT> events{Pointer(point,MOUSEEVENTF_MOVE),Pointer(point,down),Pointer(point,up)};
            Cleanup cleanup{[&]{if(accepted==2){std::vector<INPUT> release{Pointer(point,up)};Send(release,true);}}};Send(events,false,&accepted);
        }
        Pause(betweenClicksMs);
    }
}
static void Mouse(HWND window,DWORD pid,POINT point,const std::wstring& button,int count,const PointerPacing& pacing,double durationSeconds=0.0) {
    GuardNoMouseHeld();PointerTarget(window,pid,point);MouseClicks([&]{PointerTarget(window,pid,point);},point,button,count,pacing,durationSeconds);
}
static bool Extended(WORD key) { return key==VK_LEFT||key==VK_RIGHT||key==VK_UP||key==VK_DOWN||key==VK_HOME||key==VK_END||key==VK_PRIOR||key==VK_NEXT||key==VK_DELETE||key==VK_LWIN; }
static WORD KeyCode(const std::wstring& name) {
    static const std::map<std::wstring,int> known{{L"return",VK_RETURN},{L"enter",VK_RETURN},{L"tab",VK_TAB},{L"escape",VK_ESCAPE},{L"esc",VK_ESCAPE},{L"space",VK_SPACE},
        {L"backspace",VK_BACK},{L"delete",VK_DELETE},{L"forwarddelete",VK_DELETE},{L"left",VK_LEFT},{L"right",VK_RIGHT},{L"up",VK_UP},{L"down",VK_DOWN},
        {L"home",VK_HOME},{L"end",VK_END},{L"pageup",VK_PRIOR},{L"pagedown",VK_NEXT},{L",",VK_OEM_COMMA},{L".",VK_OEM_PERIOD},{L"/",VK_OEM_2},{L";",VK_OEM_1},
        {L"'",VK_OEM_7},{L"[",VK_OEM_4},{L"]",VK_OEM_6},{L"\\",VK_OEM_5},{L"=",VK_OEM_PLUS},{L"-",VK_OEM_MINUS},{L"`",VK_OEM_3},
        {L"shift",VK_SHIFT},{L"ctrl",VK_CONTROL},{L"control",VK_CONTROL},{L"controlormeta",VK_CONTROL},{L"alt",VK_MENU},{L"option",VK_MENU},
        {L"super",VK_LWIN},{L"meta",VK_LWIN},{L"cmd",VK_LWIN},{L"command",VK_LWIN},
        {L"shift_l",VK_LSHIFT},{L"shift_r",VK_RSHIFT},{L"control_l",VK_LCONTROL},{L"control_r",VK_RCONTROL},
        {L"alt_l",VK_LMENU},{L"alt_r",VK_RMENU},{L"super_l",VK_LWIN},{L"super_r",VK_RWIN},{L"meta_l",VK_LWIN},{L"meta_r",VK_RWIN},
        {L"kp_enter",VK_RETURN},{L"kp_equal",VK_OEM_NEC_EQUAL},{L"kp_multiply",VK_MULTIPLY},{L"kp_add",VK_ADD},{L"kp_subtract",VK_SUBTRACT},
        {L"kp_decimal",VK_DECIMAL},{L"kp_divide",VK_DIVIDE},{L"clear",VK_CLEAR},{L"help",VK_HELP},{L"caps_lock",VK_CAPITAL}};
    if(auto found=known.find(name);found!=known.end())return static_cast<WORD>(found->second);
    if(name.size()==1&&((name[0]>=L'a'&&name[0]<=L'z')||(name[0]>=L'0'&&name[0]<=L'9')))return static_cast<WORD>(towupper(name[0]));
    if(name.size()>=2&&name[0]==L'f'&&name.substr(1).find_first_not_of(L"0123456789")==std::wstring::npos){int n=std::stoi(name.substr(1));if(n>=1&&n<=20)return static_cast<WORD>(VK_F1+n-1);}
    if(name.size()==4&&name.starts_with(L"kp_")&&name[3]>=L'0'&&name[3]<=L'9')return static_cast<WORD>(VK_NUMPAD0+name[3]-L'0');
    Fail("Unsupported keyboard key");
}
static void PressCore(HWND layoutWindow,const std::function<void()>& verify,const std::wstring& specification,double duration=0) {
    std::vector<std::wstring> parts;size_t offset=0;
    for(;;){auto end=specification.find(L'+',offset);parts.push_back(specification.substr(offset,end-offset));if(end==std::wstring::npos)break;offset=end+1;}
    auto name=parts.back();parts.pop_back();std::vector<WORD> modifiers;
    HKL layout=GetKeyboardLayout(GetWindowThreadProcessId(layoutWindow?layoutWindow:GetForegroundWindow(),nullptr));WORD key;
    if(name==L"plus"||(name.size()==1&&name[0]>=33&&name[0]<=126)) {
        SHORT mapped=VkKeyScanExW(name==L"plus"?L'+':name[0],layout);
        if(mapped==-1)Fail("The current keyboard layout cannot produce this key");
        key=LOBYTE(mapped);BYTE required=HIBYTE(mapped);
        if(required&1)modifiers.push_back(VK_SHIFT);if(required&2)modifiers.push_back(VK_CONTROL);if(required&4)modifiers.push_back(VK_MENU);
    } else key=KeyCode(name);
    if(name==L"kp_equal"&&(MapVirtualKeyExW(key,MAPVK_VK_TO_CHAR,layout)&0xffff)!=L'=')Fail("The target keyboard layout does not expose keypad equal");
    for(auto& modifierName:parts){WORD value=0;if(modifierName==L"ctrl"||modifierName==L"control"||modifierName==L"controlormeta")value=VK_CONTROL;
        else if(modifierName==L"alt"||modifierName==L"option")value=VK_MENU;else if(modifierName==L"shift")value=VK_SHIFT;
        else if(modifierName==L"super"||modifierName==L"meta"||modifierName==L"cmd"||modifierName==L"command")value=VK_LWIN;
        else if(modifierName==L"shift_l"||modifierName==L"shift_r"||modifierName==L"control_l"||modifierName==L"control_r"||modifierName==L"alt_l"||modifierName==L"alt_r"||modifierName==L"super_l"||modifierName==L"super_r"||modifierName==L"meta_l"||modifierName==L"meta_r")value=KeyCode(modifierName);
        else Fail("Unsupported keyboard modifier");
        if(std::find(modifiers.begin(),modifiers.end(),value)==modifiers.end())modifiers.push_back(value);}
    for(WORD value:{static_cast<WORD>(VK_SHIFT),static_cast<WORD>(VK_CONTROL),static_cast<WORD>(VK_MENU),static_cast<WORD>(VK_LWIN),static_cast<WORD>(VK_RWIN),key})
        if(GetAsyncKeyState(value)&0x8000)Fail("A required input key is already held; leave physical input untouched");
    std::vector<INPUT> events;
    for(WORD value:modifiers)events.push_back(Key(value,Extended(value)?KEYEVENTF_EXTENDEDKEY:0,0,layout));
    bool extended=Extended(key)||name==L"kp_enter";
    events.push_back(Key(key,extended?KEYEVENTF_EXTENDEDKEY:0,0,layout));events.push_back(Key(key,KEYEVENTF_KEYUP|(extended?KEYEVENTF_EXTENDEDKEY:0),0,layout));
    for(auto it=modifiers.rbegin();it!=modifiers.rend();++it)events.push_back(Key(*it,KEYEVENTF_KEYUP|(Extended(*it)?KEYEVENTF_EXTENDEDKEY:0),0,layout));
    std::vector<INPUT> down(events.begin(),events.begin()+static_cast<std::ptrdiff_t>(modifiers.size()+1)),up(events.begin()+static_cast<std::ptrdiff_t>(modifiers.size()+1),events.end());
    UINT pressed = 0, released = 0;
    Cleanup cleanup{[&] {
        if (pressed != released) ReleaseKeys(events, pressed + released);
    }};
    verify();
    Send(down, false, &pressed);
    Pause(static_cast<int>(duration*1000));
    verify();
    Send(up, false, &released);
}
static void Press(HWND window,DWORD pid,const std::wstring& specification,double duration=0) {
    PressCore(window,[&]{Foreground(window,pid);},specification,duration);
}
static void TypeCore(const std::function<void()>& verify,const std::function<void()>& pressReturn,const std::wstring& text) {
    for(int key:{VK_SHIFT,VK_CONTROL,VK_MENU,VK_LWIN,VK_RWIN})if(GetAsyncKeyState(key)&0x8000)Fail("An input modifier is already held; leave physical input untouched");
    for(size_t offset=0;offset<text.size();){verify();size_t count=std::min<size_t>(20,text.size()-offset);
        if(text[offset]==L'\r'||text[offset]==L'\n'){wchar_t newline=text[offset++];pressReturn();if(newline==L'\r'&&offset<text.size()&&text[offset]==L'\n')offset++;continue;}
        for(size_t i=0;i<count;i++)if(text[offset+i]==L'\r'||text[offset+i]==L'\n'){count=i;break;}
        if(offset+count<text.size()&&IS_HIGH_SURROGATE(text[offset+count-1]))count--;std::vector<INPUT> events;
        for(size_t i=0;i<count;i++){WORD character=static_cast<WORD>(text[offset+i]);events.push_back(Key(0,KEYEVENTF_UNICODE,character));events.push_back(Key(0,KEYEVENTF_UNICODE|KEYEVENTF_KEYUP,character));}
        UINT accepted=0;Cleanup cleanup{[&]{ReleaseKeys(events,accepted);}};Send(events,false,&accepted);offset+=count;}
}
static void Type(HWND window,DWORD pid,const std::wstring& text) {
    TypeCore([&]{Foreground(window,pid);},[&]{Press(window,pid,L"return");},text);
}
static std::vector<std::pair<UINT,std::vector<BYTE>>> SaveClipboard() {
    std::vector<std::pair<UINT,std::vector<BYTE>>> saved;
    if(!OpenClipboard(nullptr))return saved;
    for(UINT format=EnumClipboardFormats(0);format;format=EnumClipboardFormats(format)){
        HANDLE handle=GetClipboardData(format);if(!handle)continue;
        SIZE_T size=GlobalSize(handle);if(!size||size>64*1024*1024)continue;
        const void* data=GlobalLock(handle);if(!data)continue;
        saved.emplace_back(format,std::vector<BYTE>(static_cast<const BYTE*>(data),static_cast<const BYTE*>(data)+size));
        GlobalUnlock(handle);
    }
    CloseClipboard();
    return saved;
}
static void RestoreClipboard(const std::vector<std::pair<UINT,std::vector<BYTE>>>& saved) {
    if(!OpenClipboard(nullptr))return;
    EmptyClipboard();
    for(const auto& entry:saved){
        HANDLE handle=GlobalAlloc(GMEM_MOVEABLE,entry.second.size());if(!handle)continue;
        void* data=GlobalLock(handle);
        if(data){memcpy(data,entry.second.data(),entry.second.size());GlobalUnlock(handle);if(!SetClipboardData(entry.first,handle))GlobalFree(handle);}
        else GlobalFree(handle);
    }
    CloseClipboard();
}
static std::string Utf8(const std::wstring& text) {
    if(text.empty())return {};
    int size=WideCharToMultiByte(CP_UTF8,0,text.data(),static_cast<int>(text.size()),nullptr,0,nullptr,nullptr);
    if(size<=0)return {};
    std::string output(static_cast<size_t>(size),'\0');
    WideCharToMultiByte(CP_UTF8,0,text.data(),static_cast<int>(text.size()),output.data(),size,nullptr,nullptr);
    return output;
}
static void SetClipboardBytes(UINT format,const std::string& bytes) {
    HANDLE handle=GlobalAlloc(GMEM_MOVEABLE,bytes.size()+1);if(!handle)return;
    void* data=GlobalLock(handle);
    if(data){memcpy(data,bytes.data(),bytes.size());static_cast<char*>(data)[bytes.size()]='\0';GlobalUnlock(handle);if(!SetClipboardData(format,handle))GlobalFree(handle);}
    else GlobalFree(handle);
}
static std::string HtmlFlavor(const std::string& fragment) {
    // The registered HTML clipboard flavor is UTF-8 with fixed-width byte offsets.
    static const char* pre="Version:0.9\r\nStartHTML:%010u\r\nEndHTML:%010u\r\nStartFragment:%010u\r\nEndFragment:%010u\r\n";
    const std::string head="<html><body>\r\n<!--StartFragment-->",tail="<!--EndFragment-->\r\n</body></html>";
    int headerLength=snprintf(nullptr,0,pre,0u,0u,0u,0u);
    if(headerLength<=0||headerLength>=256)return {};
    unsigned startHTML=static_cast<unsigned>(headerLength);
    unsigned startFragment=startHTML+static_cast<unsigned>(head.size());
    unsigned endFragment=startFragment+static_cast<unsigned>(fragment.size());
    unsigned endHTML=endFragment+static_cast<unsigned>(tail.size());
    char header[256];
    int written=snprintf(header,sizeof(header),pre,startHTML,endHTML,startFragment,endFragment);
    if(written!=headerLength)return {};
    return std::string(header,static_cast<size_t>(written))+head+fragment+tail;
}
static void PasteCore(const std::function<void()>& pressPaste,const std::wstring& text,const std::wstring& format) {
    if(format!=L"text"&&format!=L"md"&&format!=L"html")Fail("Unsupported paste format");
    // Snapshot the user's clipboard so the paste can put it back afterwards.
    auto saved=SaveClipboard();
    struct Restore{std::vector<std::pair<UINT,std::vector<BYTE>>>* value;~Restore(){RestoreClipboard(*value);}}restore{&saved};
    if(!OpenClipboard(nullptr))Fail("The system clipboard is locked by another window; the paste was not sent");
    bool published=false;
    EmptyClipboard();
    size_t bytes=(text.size()+1)*sizeof(wchar_t);
    HANDLE handle=GlobalAlloc(GMEM_MOVEABLE,bytes);
    if(handle){
        void* data=GlobalLock(handle);
        if(data){memcpy(data,text.data(),text.size()*sizeof(wchar_t));static_cast<wchar_t*>(data)[text.size()]=L'\0';GlobalUnlock(handle);published=SetClipboardData(CF_UNICODETEXT,handle)!=nullptr;if(!published)GlobalFree(handle);}
        else GlobalFree(handle);
    }
    std::string utf8=Utf8(text);
    if(published&&format==L"md"){UINT markdown=RegisterClipboardFormatW(L"Markdown");if(markdown)SetClipboardBytes(markdown,utf8);}
    if(published&&format==L"html"){UINT html=RegisterClipboardFormatW(L"HTML Format");std::string body=HtmlFlavor(utf8);if(html&&!body.empty())SetClipboardBytes(html,body);}
    CloseClipboard();
    if(!published)Fail("The system clipboard rejected the paste content");
    pressPaste();
    // Give the target window time to read the clipboard before restoring it.
    Pause(250);
}
static void Paste(HWND window,DWORD pid,const std::wstring& text,const std::wstring& format) {
    PasteCore([&]{Press(window,pid,L"ctrl+v");},text,format);
}
static void SelectText(IUIAutomationElement* element,const JsonObject& args) {
    BOOL password=TRUE;element->get_CurrentIsPassword(&password);if(password)Fail("Secure fields do not expose selectable text");
    auto pattern=Pattern<IUIAutomationTextPattern>(element,UIA_TextPatternId);if(!pattern)Fail("This field does not expose native text selection");
    com_ptr<IUIAutomationTextRange> all;Require(pattern->get_DocumentRange(all.put()),"Text field range is unavailable");
    auto text=Text(args,L"text",50000),prefix=Text(args,L"prefix",50000,true),suffix=Text(args,L"suffix",50000,true),selection=Text(args,L"selection");
    auto match=prefix+text+suffix;BString needle;needle.value=SysAllocStringLen(match.data(),static_cast<UINT>(match.size()));if(!needle.value)Fail("Text selection allocation failed");
    com_ptr<IUIAutomationTextRange> found;Require(all->FindText(needle.value,FALSE,FALSE,found.put()),"Text selection lookup failed");if(!found)Fail("Selection text is no longer present");
    com_ptr<IUIAutomationTextRange> tail;Require(all->Clone(tail.put()),"Text range could not be copied");
    Require(tail->MoveEndpointByRange(TextPatternRangeEndpoint_Start,found.get(),TextPatternRangeEndpoint_Start),"Text range boundary is unavailable");int moved=0;
    Require(tail->MoveEndpointByUnit(TextPatternRangeEndpoint_Start,TextUnit_Character,1,&moved),"Text range boundary is unavailable");com_ptr<IUIAutomationTextRange> another;
    Require(tail->FindText(needle.value,FALSE,FALSE,another.put()),"Text selection uniqueness check failed");if(another)Fail("Selection text is ambiguous; provide its prefix and suffix");
    if(!prefix.empty()){Require(found->MoveEndpointByUnit(TextPatternRangeEndpoint_Start,TextUnit_Character,static_cast<int>(prefix.size()),&moved),"Text selection start failed");if(moved!=static_cast<int>(prefix.size()))Fail("Text selection offset changed");}
    if(!suffix.empty()){Require(found->MoveEndpointByUnit(TextPatternRangeEndpoint_End,TextUnit_Character,-static_cast<int>(suffix.size()),&moved),"Text selection end failed");if(moved!=-static_cast<int>(suffix.size()))Fail("Text selection offset changed");}
    if(selection==L"cursor_before")Require(found->MoveEndpointByRange(TextPatternRangeEndpoint_End,found.get(),TextPatternRangeEndpoint_Start),"Text cursor placement failed");
    else if(selection==L"cursor_after")Require(found->MoveEndpointByRange(TextPatternRangeEndpoint_Start,found.get(),TextPatternRangeEndpoint_End),"Text cursor placement failed");
    else if(selection!=L"text")Fail("Unsupported text selection mode");
    Require(element->SetFocus(),"Text field could not receive focus");Require(found->Select(),"Native text selection failed");
}
static void Secondary(IUIAutomationElement* element,const std::wstring& action) {
    if(action==L"Invoke"){auto p=Pattern<IUIAutomationInvokePattern>(element,UIA_InvokePatternId);if(p){Require(p->Invoke(),"Native Invoke failed; action was not retried");return;}}
    if(action==L"Toggle"){auto p=Pattern<IUIAutomationTogglePattern>(element,UIA_TogglePatternId);if(p){Require(p->Toggle(),"Native Toggle failed; action was not retried");return;}}
    if(action==L"Expand"||action==L"Collapse"){auto p=Pattern<IUIAutomationExpandCollapsePattern>(element,UIA_ExpandCollapsePatternId);if(p){Require(action==L"Expand"?p->Expand():p->Collapse(),"Native expansion failed; action was not retried");return;}}
    if(action==L"Select"){auto p=Pattern<IUIAutomationSelectionItemPattern>(element,UIA_SelectionItemPatternId);if(p){Require(p->Select(),"Native Select failed; action was not retried");return;}}
    Fail("Element no longer exposes the requested secondary action");
}
static JsonObject Action(const JsonObject& args) {
    Presence(args);auto identity=args.GetNamedObject(L"app");DWORD pid=VerifyApp(identity);HWND window=WindowFor(pid);
    if (IsConfirmedActionGrace(args)) RestoreConfirmedForeground(window);
    Foreground(window,pid);RECT bounds=WindowBounds(window);
    auto expected=static_cast<UINT_PTR>(Number(args,L"windowId",1,9007199254740991));
    if(reinterpret_cast<UINT_PTR>(window)!=expected||!SameBounds(bounds,ReadBounds(args.GetNamedObject(L"windowBounds"))))Fail("Approved window changed; read fresh app state before sending input");
    auto automation=create_instance<IUIAutomation>(CLSID_CUIAutomation);com_ptr<IUIAutomationElement> element;
    auto name=Text(args,L"name");
    auto actionPacing = PointerPacingFromArgs(args);
    HWND beforeFg = GetForegroundWindow();
    auto beforeLuma = actionPacing.settleDelayMs <= 120 ? SampleFastLumaGrid(&bounds) : std::vector<uint8_t>{};
    if(args.HasKey(L"element"))element=Element(automation.get(),window,args.GetNamedObject(L"element"),name==L"set_value");
    if(name==L"click"){
        if(args.HasKey(L"key"))Fail("Computer Use click key is unavailable on Windows");
        double duration = args.HasKey(L"duration") ? Number(args, L"duration", 0, 30) : 0.0;
        auto button=Text(args,L"mouse_button");int count=static_cast<int>(Number(args,L"click_count",1,5));
        auto invoke=element?Pattern<IUIAutomationInvokePattern>(element.get(),UIA_InvokePatternId):com_ptr<IUIAutomationInvokePattern>{};
        if(invoke&&count==1&&button==L"left"&&duration<=0.0){Foreground(window,pid);Require(invoke->Invoke(),"Native Invoke failed; action was not retried");postedAt=Now();}
        else{POINT point{};if(element){RECT r{};Require(element->get_CurrentBoundingRectangle(&r),"Element bounds are unavailable");point={(r.left+r.right)/2,(r.top+r.bottom)/2};if(!PtInRect(&bounds,point))Fail("Element is outside the approved window");}
            else point=Point(args.GetNamedObject(L"point"),bounds);Mouse(window,pid,point,button,count,PointerPacingFromArgs(args),duration);}
    }else if(name==L"perform_secondary_action"){if(!element)Fail("An accessibility element is required");Foreground(window,pid);Secondary(element.get(),Text(args,L"action",512));postedAt=Now();
    }else if(name==L"set_value"){
        if(!element)Fail("An accessibility element is required");auto pattern=Pattern<IUIAutomationValuePattern>(element.get(),UIA_ValuePatternId);BOOL readonly=TRUE;
        if(!pattern||FAILED(pattern->get_CurrentIsReadOnly(&readonly))||readonly)Fail("Element value is not writable");auto value=Text(args,L"value",50000,true);Foreground(window,pid);
        BString text;text.value=SysAllocStringLen(value.data(),static_cast<UINT>(value.size()));if(!text.value)Fail("Value allocation failed");
        Require(pattern->SetValue(text.value),"Native value write failed; action was not retried");postedAt=Now();
    }else if(name==L"select_text"){if(!element)Fail("An accessibility element is required");Foreground(window,pid);SelectText(element.get(),args);postedAt=Now();
    }else if(name==L"press_key")Press(window,pid,Text(args,L"key",128),args.HasKey(L"duration")?Number(args,L"duration",0,30):0);
    else if(name==L"type_text")Type(window,pid,Text(args,L"text",50000,true));
    else if(name==L"paste")Paste(window,pid,Text(args,L"text",50000,true),args.HasKey(L"format")?Text(args,L"format"):std::wstring(L"text"));
    else if(name==L"scroll"){
        auto direction=Text(args,L"direction");double pages=Number(args,L"pages",0.1,10);
        if(direction!=L"up"&&direction!=L"down"&&direction!=L"left"&&direction!=L"right")Fail("Unsupported scroll direction");
        auto scroll=element?Pattern<IUIAutomationScrollPattern>(element.get(),UIA_ScrollPatternId):com_ptr<IUIAutomationScrollPattern>{};
        if(scroll&&std::floor(pages)==pages){for(int i=0;i<static_cast<int>(pages);i++){Foreground(window,pid);Require(scroll->Scroll(direction==L"left"?ScrollAmount_LargeDecrement:direction==L"right"?ScrollAmount_LargeIncrement:ScrollAmount_NoAmount,
            direction==L"up"?ScrollAmount_LargeDecrement:direction==L"down"?ScrollAmount_LargeIncrement:ScrollAmount_NoAmount),"Native scroll failed; action was not retried");postedAt=Now();}}
        else{POINT point{};
            if(element){RECT r{};Require(element->get_CurrentBoundingRectangle(&r),"Scroll element bounds are unavailable");point={(r.left+r.right)/2,(r.top+r.bottom)/2};if(!PtInRect(&bounds,point))Fail("Scroll element is outside the approved window");}
            else point=Point(args.GetNamedObject(L"point"),bounds);
            PointerTarget(window,pid,point);
            LONG delta=static_cast<LONG>(std::lround(pages*WHEEL_DELTA));if(direction==L"down"||direction==L"left")delta=-delta;
            std::vector<INPUT> events{Pointer(point,MOUSEEVENTF_MOVE),Pointer(point,direction==L"left"||direction==L"right"?MOUSEEVENTF_HWHEEL:MOUSEEVENTF_WHEEL,static_cast<DWORD>(delta))};Send(events);}
    }else if(name==L"drag"){
        GuardNoMouseHeld();
        auto pacing=PointerPacingFromArgs(args);
        POINT from=Point(args.GetNamedObject(L"from"),bounds),to=Point(args.GetNamedObject(L"to"),bounds);PointerTarget(window,pid,from);PointerTarget(window,pid,to);
        MovePointerSmooth([&]{Presence(args);PointerTarget(window,pid,from);},from,pacing);
        POINT current=from;UINT accepted=0;Cleanup release{[&]{if(accepted==2){std::vector<INPUT> input{Pointer(current,MOUSEEVENTF_LEFTUP)};Send(input,true);}}};
        std::vector<INPUT> begin{Pointer(from,MOUSEEVENTF_MOVE),Pointer(from,MOUSEEVENTF_LEFTDOWN)};Send(begin,false,&accepted);
        for(int i=1;i<=pacing.dragSteps;i++){Check();Presence(args);Foreground(window,pid);current={from.x+(to.x-from.x)*i/pacing.dragSteps,from.y+(to.y-from.y)*i/pacing.dragSteps};PointerTarget(window,pid,current);std::vector<INPUT> move{Pointer(current,MOUSEEVENTF_MOVE)};Send(move);Pause(pacing.dragStepDelayMs);}
    }else Fail("Unknown Computer Use input operation");
    SettleAfterAction(&bounds, beforeLuma, beforeFg, actionPacing);
    JsonObject result;result.Insert(L"applied",B(true));
    HWND afterFg = GetForegroundWindow();
    if (afterFg && afterFg != window) {
        DWORD afterPid = 0;
        GetWindowThreadProcessId(afterFg, &afterPid);
        if (afterPid != pid) result.Insert(L"focusChanged", B(true));
    }
    return result;
}
// Long-lived escape watch: reports the physical Escape key as framed stdout
// events until the host stops it. Input this helper posts itself carries the
// 0x4b435541 extra-info mark, so the model can never stop its own turn with a
// key it sent; any other Escape press stops the turn.
static DWORD EscapePumpThread = 0;
static double LastEscapeAt = 0;
static HHOOK EscapeHook = nullptr;
static void EmitWatchFrame(const char* json) { std::cout<<json<<'\n';std::cout.flush(); }
static LRESULT CALLBACK EscapeHookProc(int code, WPARAM wParam, LPARAM lParam) {
    if(code==HC_ACTION&&(wParam==WM_KEYDOWN||wParam==WM_SYSKEYDOWN)){
        auto* key=reinterpret_cast<KBDLLHOOKSTRUCT*>(lParam);
        if(key->vkCode==VK_ESCAPE&&key->dwExtraInfo!=0x4b435541ull){
            double now=Now();
            // One report per second absorbs the key repeat of a held Escape.
            if(now-LastEscapeAt>=1000.0){LastEscapeAt=now;EmitWatchFrame("{\"event\":\"escape\"}");}
        }
    }
    return CallNextHookEx(EscapeHook,code,wParam,lParam);
}
// Defined below with the one-shot request reader; the watch needs it first.
static std::string Line(size_t limit);
static void WatchEscape() {
    EscapePumpThread=GetCurrentThreadId();
    // The host stops the watch with a framed {"stop":true}; stdin EOF (the host
    // is gone) stops it too. Line() returns empty strings forever after EOF, so
    // the stream state must end the loop or the watch would never settle.
    std::thread([]{
        try{for(;;){auto frame=Line(1024);if(frame.find("\"stop\":true")!=std::string::npos||std::cin.eof())break;}}catch(...){}
        PostThreadMessageW(EscapePumpThread,WM_QUIT,0,0);
    }).detach();
    EscapeHook=SetWindowsHookExW(WH_KEYBOARD_LL,EscapeHookProc,GetModuleHandleW(nullptr),0);
    if(!EscapeHook){EmitWatchFrame("{\"event\":\"unavailable\",\"reason\":\"windows-keyboard-hook-refused\"}");return;}
    fputs("klaus-escape-watch-started\n",stderr);fflush(stderr);
    MSG message;
    while(GetMessageW(&message,nullptr,0,0)>0){TranslateMessage(&message);DispatchMessage(&message);}
    UnhookWindowsHookEx(EscapeHook);EscapeHook=nullptr;
    EmitWatchFrame("{\"event\":\"stopped\"}");
}
static constexpr UINT UserYieldEventMsg = WM_APP + 2;
static constexpr WPARAM UserYieldSourceMouse = 1;
static constexpr WPARAM UserYieldSourceKeyboard = 2;
static constexpr WPARAM UserYieldSourceWheel = 3;
static constexpr WPARAM UserYieldSourcePointer = 4;
static constexpr WPARAM UserYieldSourceClick = 5;
static std::atomic<DWORD> YieldPumpThread{0};
static std::atomic<bool> YieldFired{false};
static std::atomic<bool> YieldContinuous{false};
static HHOOK YieldMouseHook = nullptr;
static HHOOK YieldKeyboardHook = nullptr;
static double YieldArmedAt = 0;
static double YieldGraceMs = 300.0;
static double YieldMoveThresholdSq = 24.0 * 24.0;
static double YieldLastEmitAt = 0;
static bool YieldHasAnchor = false;
static POINT YieldAnchor{0, 0};
static bool YieldHasOwnPoint = false;
static POINT YieldLastOwnPoint{0, 0};
static double YieldLastOwnAt = 0;

static void SignalUserYield(WPARAM source) {
    if (YieldContinuous.load(std::memory_order_relaxed)) {
        const double now = Now();
        if (YieldLastEmitAt > 0 && (now - YieldLastEmitAt) < 150.0) return;
        YieldLastEmitAt = now;
        PostThreadMessageW(YieldPumpThread.load(), UserYieldEventMsg, source, 0);
        return;
    }
    if (!YieldFired.exchange(true)) {
        PostThreadMessageW(YieldPumpThread.load(), UserYieldEventMsg, source, 0);
    }
}
static LRESULT CALLBACK UserYieldKeyboardProc(int code, WPARAM wParam, LPARAM lParam) {
    if (code == HC_ACTION && (wParam == WM_KEYDOWN || wParam == WM_SYSKEYDOWN) && !YieldFired.load(std::memory_order_relaxed)) {
        const auto* key = reinterpret_cast<const KBDLLHOOKSTRUCT*>(lParam);
        // Helper-injected keys always carry 0x4b435541ull; Escape belongs to WatchEscape.
        if (key->dwExtraInfo != 0x4b435541ull && key->vkCode != VK_ESCAPE) {
            if (Now() - YieldArmedAt >= YieldGraceMs) {
                SignalUserYield(UserYieldSourceKeyboard);
            }
        }
    }
    return CallNextHookEx(YieldKeyboardHook, code, wParam, lParam);
}
static LRESULT CALLBACK UserYieldMouseProc(int code, WPARAM wParam, LPARAM lParam) {
    if (code == HC_ACTION && !YieldFired.load(std::memory_order_relaxed)) {
        const auto* mouse = reinterpret_cast<const MSLLHOOKSTRUCT*>(lParam);
        const double now = Now();
        // Self-injected pointer/wheel/drag input carries 0x4b435541ull and never triggers yield.
        if (mouse->dwExtraInfo == 0x4b435541ull) {
            YieldLastOwnPoint = mouse->pt;
            YieldHasOwnPoint = true;
            YieldLastOwnAt = now;
            YieldAnchor = mouse->pt;
            YieldHasAnchor = true;
            return CallNextHookEx(YieldMouseHook, code, wParam, lParam);
        }
        if (now - YieldArmedAt < YieldGraceMs) {
            return CallNextHookEx(YieldMouseHook, code, wParam, lParam);
        }
        if (wParam == WM_LBUTTONDOWN || wParam == WM_RBUTTONDOWN || wParam == WM_MBUTTONDOWN || wParam == WM_XBUTTONDOWN) {
            SignalUserYield(UserYieldSourceClick);
        } else if (wParam == WM_MOUSEWHEEL || wParam == WM_MOUSEHWHEEL) {
            SignalUserYield(UserYieldSourceWheel);
        } else if (wParam == WM_MOUSEMOVE) {
            // Non-own injected moves (e.g. remote desktop virtual cursors) do not trip soft pause.
            if ((mouse->flags & LLMHF_INJECTED) == 0) {
                if (YieldHasOwnPoint && (now - YieldLastOwnAt) < 120.0) {
                    const double dxOwn = static_cast<double>(mouse->pt.x - YieldLastOwnPoint.x);
                    const double dyOwn = static_cast<double>(mouse->pt.y - YieldLastOwnPoint.y);
                    if (dxOwn * dxOwn + dyOwn * dyOwn < YieldMoveThresholdSq) {
                        return CallNextHookEx(YieldMouseHook, code, wParam, lParam);
                    }
                }
                if (!YieldHasAnchor) {
                    YieldAnchor = mouse->pt;
                    YieldHasAnchor = true;
                } else {
                    const double dx = static_cast<double>(mouse->pt.x - YieldAnchor.x);
                    const double dy = static_cast<double>(mouse->pt.y - YieldAnchor.y);
                    if (dx * dx + dy * dy >= YieldMoveThresholdSq) {
                        YieldAnchor = mouse->pt;
                        SignalUserYield(UserYieldSourcePointer);
                    }
                }
            }
        }
    }
    return CallNextHookEx(YieldMouseHook, code, wParam, lParam);
}
static void WatchUserYield(const JsonObject& args) {
    double threshold = 24.0;
    if (args.HasKey(L"moveThresholdPx")) {
        const double v = Number(args, L"moveThresholdPx", 4, 256);
        threshold = v;
    }
    double graceMs = 300.0;
    if (args.HasKey(L"graceMs")) {
        graceMs = Number(args, L"graceMs", 0, 5000);
    }
    YieldMoveThresholdSq = threshold * threshold;
    YieldGraceMs = graceMs;
    YieldContinuous.store(
        args.HasKey(L"continuous")
        && args.GetNamedValue(L"continuous").ValueType() == JsonValueType::Boolean
        && args.GetNamedBoolean(L"continuous"));
    YieldLastEmitAt = 0;
    YieldFired.store(false);
    YieldHasAnchor = false;
    YieldHasOwnPoint = false;
    YieldLastOwnAt = 0;

    MSG message{};
    PeekMessageW(&message, nullptr, 0, 0, PM_NOREMOVE);
    YieldPumpThread.store(GetCurrentThreadId());

    YieldKeyboardHook = SetWindowsHookExW(WH_KEYBOARD_LL, UserYieldKeyboardProc, GetModuleHandleW(nullptr), 0);
    YieldMouseHook = SetWindowsHookExW(WH_MOUSE_LL, UserYieldMouseProc, GetModuleHandleW(nullptr), 0);
    if (!YieldKeyboardHook || !YieldMouseHook) {
        if (YieldKeyboardHook) { UnhookWindowsHookEx(YieldKeyboardHook); YieldKeyboardHook = nullptr; }
        if (YieldMouseHook) { UnhookWindowsHookEx(YieldMouseHook); YieldMouseHook = nullptr; }
        EmitWatchFrame("{\"event\":\"unavailable\",\"reason\":\"windows-user-yield-hook-refused\"}");
        return;
    }
    YieldArmedAt = Now();
    std::thread([] {
        try {
            for (;;) {
                auto frame = Line(1024);
                if (frame.find("\"stop\":true") != std::string::npos || std::cin.eof()) break;
            }
        } catch (...) {}
        PostThreadMessageW(YieldPumpThread.load(), WM_QUIT, 0, 0);
    }).detach();
    fputs("klaus-user-yield-watch-started\n", stderr);
    fflush(stderr);
    while (GetMessageW(&message, nullptr, 0, 0) > 0) {
        if (message.message == UserYieldEventMsg) {
            const char* source = message.wParam == UserYieldSourceKeyboard ? "keyboard"
                : (message.wParam == UserYieldSourceWheel ? "wheel"
                    : (message.wParam == UserYieldSourceClick ? "click"
                        : (message.wParam == UserYieldSourcePointer ? "pointer" : "mouse")));
            std::string payload = std::string("{\"event\":\"physicalInput\",\"source\":\"") + source + "\"}";
            EmitWatchFrame(payload.c_str());
            if (!YieldContinuous.load(std::memory_order_relaxed)) break;
        }
        TranslateMessage(&message);
        DispatchMessage(&message);
    }
    if (YieldKeyboardHook) { UnhookWindowsHookEx(YieldKeyboardHook); YieldKeyboardHook = nullptr; }
    if (YieldMouseHook) { UnhookWindowsHookEx(YieldMouseHook); YieldMouseHook = nullptr; }
    EmitWatchFrame("{\"event\":\"stopped\"}");
}
static constexpr UINT HistoryWake = WM_APP + 1;
static std::atomic<DWORD> HistoryPump{0};
static std::atomic<bool> HistoryDirty{true}, HistoryStop{false};
static void CALLBACK HistoryChanged(HWINEVENTHOOK, DWORD event, HWND window, LONG object, LONG child, DWORD, DWORD) {
    if (event != EVENT_SYSTEM_FOREGROUND && (object != OBJID_WINDOW || child != 0 || window != GetForegroundWindow())) return;
    if (!HistoryDirty.exchange(true)) PostThreadMessageW(HistoryPump.load(), HistoryWake, 0, 0);
}
static void WatchHistory() {
    try { InteractiveSession(); auto automation = create_instance<IUIAutomation>(CLSID_CUIAutomation); if (!automation) Fail("UI Automation unavailable"); }
    catch (...) { EmitWatchFrame("{\"event\":\"unavailable\",\"reason\":\"windows-ui-automation-unavailable\"}"); return; }
    MSG message{};
    PeekMessageW(&message, nullptr, 0, 0, PM_NOREMOVE);
    HistoryPump.store(GetCurrentThreadId());
    const auto foregroundHook = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, nullptr, HistoryChanged, 0, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);
    const auto titleHook = SetWinEventHook(EVENT_OBJECT_NAMECHANGE, EVENT_OBJECT_NAMECHANGE, nullptr, HistoryChanged, 0, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);
    const auto timer = SetTimer(nullptr, 0, 250, nullptr);
    if (!timer) {
        if (foregroundHook) UnhookWinEvent(foregroundHook);
        if (titleHook) UnhookWinEvent(titleHook);
        EmitWatchFrame("{\"event\":\"unavailable\",\"reason\":\"windows-history-timer-unavailable\"}");
        return;
    }
    std::thread([] {
        try { for (;;) { auto frame = Line(1024); if (frame.find("\"stop\":true") != std::string::npos || std::cin.eof()) break; } } catch (...) {}
        HistoryStop.store(true);
        PostThreadMessageW(HistoryPump.load(), WM_QUIT, 0, 0);
    }).detach();
    DWORD lastPid = 0;
    std::wstring bundle, lastTitle;
    auto sample = [&] {
        const HWND window = GetForegroundWindow();
        DWORD pid = 0;
        if (window) GetWindowThreadProcessId(window, &pid);
        if (!pid || pid == GetCurrentProcessId()) return;
        if (pid != lastPid) {
            lastPid = pid;
            lastTitle.clear();
            const auto path = ProcessPath(pid);
            bundle = Lower(path.substr(path.find_last_of(L"\\/") + 1));
            auto name = BaseName(path);
            if (name.empty()) name = L"Application";
            JsonObject frame;
            frame.Insert(L"event", S(L"appActivated")); frame.Insert(L"at", N(Now()));
            if (!bundle.empty()) frame.Insert(L"bundleId", S(bundle));
            frame.Insert(L"name", S(name)); frame.Insert(L"pid", N(pid));
            EmitWatchFrame(to_string(frame.Stringify()).c_str());
        }
        wchar_t buffer[513]{};
        const int length = GetWindowTextW(window, buffer, 513);
        const std::wstring title(buffer, static_cast<size_t>(length));
        const auto lower = Lower(title);
        bool privateWindow = bundle == L"tor.exe";
        for (const auto* marker : {L"private browsing", L"incognito", L"inprivate", L"private window", L"プライベート", L"シークレット", L"无痕", L"無痕", L"隐私", L"隱私"})
            privateWindow = privateWindow || lower.find(marker) != std::wstring::npos;
        if (privateWindow || title.empty()) { lastTitle.clear(); return; }
        if (title == lastTitle) return;
        lastTitle = title;
        JsonObject frame;
        frame.Insert(L"event", S(L"windowTitle")); frame.Insert(L"at", N(Now()));
        if (!bundle.empty()) frame.Insert(L"bundleId", S(bundle));
        frame.Insert(L"title", S(title));
        EmitWatchFrame(to_string(frame.Stringify()).c_str());
    };
    fputs("klaus-history-watch-started\n", stderr); fflush(stderr);
    const auto deadline = Clock::now() + std::chrono::hours(24);
    sample();
    while (!HistoryStop.load() && Clock::now() < deadline && GetMessageW(&message, nullptr, 0, 0) > 0) {
        if (message.message == WM_TIMER || (message.message == HistoryWake && HistoryDirty.load())) {
            HistoryDirty.store(false);
            sample();
        }
    }
    KillTimer(nullptr, timer);
    if (foregroundHook) UnhookWinEvent(foregroundHook);
    if (titleHook) UnhookWinEvent(titleHook);
    EmitWatchFrame("{\"event\":\"stopped\"}");
}
static RECT VirtualScreenRect() {
    RECT rect{GetSystemMetrics(SM_XVIRTUALSCREEN),GetSystemMetrics(SM_YVIRTUALSCREEN),0,0};
    rect.right=rect.left+GetSystemMetrics(SM_CXVIRTUALSCREEN);rect.bottom=rect.top+GetSystemMetrics(SM_CYVIRTUALSCREEN);
    if(rect.right<=rect.left||rect.bottom<=rect.top)Fail("The desktop display geometry is unavailable");
    return rect;
}
static POINT DesktopPoint(const JsonObject& args) {
    auto rect=VirtualScreenRect();
    double x=Number(args,L"x",rect.left,rect.right),y=Number(args,L"y",rect.top,rect.bottom);
    POINT point{static_cast<LONG>(std::floor(x)),static_cast<LONG>(std::floor(y))};
    if(!PtInRect(&rect,point))Fail("Input point is outside the desktop");
    return point;
}
static void DesktopFocus(const std::wstring& path,DWORD pid) {
    Check();HWND window=GetForegroundWindow();DWORD active=0;
    if(window)GetWindowThreadProcessId(window,&active);
    if(!window||active!=pid||Lower(ProcessPath(active))!=Lower(path))Fail("The foreground application changed; take a new desktop screenshot");
}
static void DesktopIdentity(const JsonObject& args) {
    if(!args.HasKey(L"app"))Fail("Desktop input needs the foreground application identity from a fresh desktop screenshot");
    auto identity=args.GetNamedObject(L"app");
    DesktopFocus(Text(identity,L"path"),static_cast<DWORD>(Number(identity,L"pid",1,INT32_MAX)));
}
struct DesktopMonitor { HMONITOR handle; RECT bounds; };
static std::vector<DesktopMonitor> VisibleMonitors() {
    std::vector<DesktopMonitor> monitors;
    if(!EnumDisplayMonitors(nullptr,nullptr,[](HMONITOR handle,HDC,LPRECT,LPARAM data)->BOOL{
        auto& rows=*reinterpret_cast<std::vector<DesktopMonitor>*>(data);
        MONITORINFO info{};info.cbSize=sizeof(info);
        if(GetMonitorInfoW(handle,&info))rows.push_back({handle,info.rcMonitor});
        return TRUE;},reinterpret_cast<LPARAM>(&monitors))||monitors.empty())Fail("Desktop display enumeration failed");
    Check();return monitors;
}
static double DisplayScaleFactor(HMONITOR monitor) {
    using GetDpiForMonitorFn = HRESULT(WINAPI*)(HMONITOR, int, UINT*, UINT*);
    static GetDpiForMonitorFn fn = []() -> GetDpiForMonitorFn {
        HMODULE mod = LoadLibraryW(L"shcore.dll");
        if (!mod) return nullptr;
        return reinterpret_cast<GetDpiForMonitorFn>(GetProcAddress(mod, "GetDpiForMonitor"));
    }();
    if (fn && monitor) {
        UINT dpiX = 96, dpiY = 96;
        if (SUCCEEDED(fn(monitor, 0, &dpiX, &dpiY)) && dpiX >= 48 && dpiX <= 960) {
            (void)dpiY;
            return static_cast<double>(dpiX) / 96.0;
        }
    }
    return 1.0;
}
static JsonObject ForegroundWindowInfo() {
    JsonObject result;
    HWND fg = GetForegroundWindow();
    if (!fg) return result;
    DWORD pid = 0;
    GetWindowThreadProcessId(fg, &pid);
    if (!pid || pid == GetCurrentProcessId()) return result;
    result.Insert(L"pid", N(pid));
    result.Insert(L"windowId", N(static_cast<double>(reinterpret_cast<UINT_PTR>(fg))));
    auto path = ProcessPath(pid);
    if (!path.empty()) {
        auto bundle = Lower(path.substr(path.find_last_of(L"\\/") + 1));
        if (!bundle.empty()) result.Insert(L"bundleId", S(bundle));
    }
    RECT rect{};
    if (GetWindowRect(fg, &rect) && rect.right > rect.left && rect.bottom > rect.top) {
        result.Insert(L"bounds", Rectangle(rect));
    }
    return result;
}
static void BlendPixelBGRA(std::vector<BYTE>& pixels, UINT width, UINT height, int x, int y, BYTE r, BYTE g, BYTE b, double alpha) {
    if (x < 0 || y < 0 || x >= static_cast<int>(width) || y >= static_cast<int>(height) || alpha <= 0.0) return;
    BYTE* px = pixels.data() + (static_cast<size_t>(y) * width + static_cast<size_t>(x)) * 4;
    const double inv = 1.0 - alpha;
    px[0] = static_cast<BYTE>(std::clamp(std::lround(b * alpha + px[0] * inv), 0L, 255L));
    px[1] = static_cast<BYTE>(std::clamp(std::lround(g * alpha + px[1] * inv), 0L, 255L));
    px[2] = static_cast<BYTE>(std::clamp(std::lround(r * alpha + px[2] * inv), 0L, 255L));
    px[3] = 255;
}
static bool PointInPolygon2D(double px, double py, const double (*poly)[2], int count) {
    bool inside = false;
    for (int i = 0, j = count - 1; i < count; j = i++) {
        const double xi = poly[i][0], yi = poly[i][1];
        const double xj = poly[j][0], yj = poly[j][1];
        if (((yi > py) != (yj > py)) && (px < (xj - xi) * (py - yi) / ((yj - yi) + 1e-12) + xi)) {
            inside = !inside;
        }
    }
    return inside;
}
static double DistanceToSegmentSq(double px, double py, double x1, double y1, double x2, double y2) {
    const double dx = x2 - x1, dy = y2 - y1;
    const double lenSq = dx * dx + dy * dy;
    const double t = lenSq > 1e-9 ? std::clamp(((px - x1) * dx + (py - y1) * dy) / lenSq, 0.0, 1.0) : 0.0;
    const double ex = px - (x1 + t * dx), ey = py - (y1 + t * dy);
    return ex * ex + ey * ey;
}
static void CompositeCursorBGRA(std::vector<BYTE>& pixels, UINT width, UINT height, double cx, double cy, double scale) {
    const double s = std::clamp(scale, 0.8, 2.2);
    const double ringR = 4.5 * s;
    const double ringHalf = std::max(0.8, 0.85 * s);
    const double poly[7][2] = {
        { cx + 0.0 * s,  cy + 0.0 * s },
        { cx + 0.0 * s,  cy + 17.5 * s },
        { cx + 4.2 * s,  cy + 13.6 * s },
        { cx + 7.4 * s,  cy + 20.0 * s },
        { cx + 10.0 * s, cy + 18.8 * s },
        { cx + 6.9 * s,  cy + 12.5 * s },
        { cx + 12.6 * s, cy + 12.5 * s },
    };
    const double outlineRadius = std::max(1.2, 1.45 * s);
    const double outlineSq = outlineRadius * outlineRadius;
    const int minX = std::max(0, static_cast<int>(std::floor(cx - ringR - 3.0 * s)));
    const int maxX = std::min(static_cast<int>(width) - 1, static_cast<int>(std::ceil(cx + 15.0 * s)));
    const int minY = std::max(0, static_cast<int>(std::floor(cy - ringR - 3.0 * s)));
    const int maxY = std::min(static_cast<int>(height) - 1, static_cast<int>(std::ceil(cy + 22.0 * s)));
    for (int y = minY; y <= maxY; ++y) {
        for (int x = minX; x <= maxX; ++x) {
            const double px = static_cast<double>(x) + 0.5;
            const double py = static_cast<double>(y) + 0.5;
            const double distTip = std::hypot(px - cx, py - cy);
            if (std::abs(distTip - ringR) <= ringHalf) {
                BlendPixelBGRA(pixels, width, height, x, y, 245, 158, 11, 0.90);
            }
            const bool inside = PointInPolygon2D(px, py, poly, 7);
            double minEdgeSq = 1e9;
            for (int i = 0; i < 7; ++i) {
                const int j = (i + 1) % 7;
                minEdgeSq = std::min(minEdgeSq, DistanceToSegmentSq(px, py, poly[i][0], poly[i][1], poly[j][0], poly[j][1]));
            }
            if (minEdgeSq <= outlineSq) {
                BlendPixelBGRA(pixels, width, height, x, y, 15, 23, 42, 0.96);
            } else if (inside) {
                BlendPixelBGRA(pixels, width, height, x, y, 255, 255, 255, 0.98);
            }
        }
    }
}
static JsonObject DesktopState(const JsonObject& args) {
    Desktop();if(!GraphicsCaptureSession::IsSupported())Fail("Windows Graphics Capture is unavailable");
    auto options = CaptureOptionsFromArgs(args);
    auto monitors=VisibleMonitors();auto virtualBounds=VirtualScreenRect();
    POINT cursorPt{0, 0};
    const bool hasCursor = GetCursorPos(&cursorPt) != FALSE;
    UINT canvasWidth=static_cast<UINT>(virtualBounds.right-virtualBounds.left),canvasHeight=static_cast<UINT>(virtualBounds.bottom-virtualBounds.top);
    if(static_cast<int64_t>(canvasWidth)*canvasHeight>32000000)Fail("The desktop display geometry exceeds the capture limit");
    auto devices=MakeCaptureDevices();
    std::vector<BYTE> canvas(static_cast<size_t>(canvasWidth)*canvasHeight*4);JsonArray displays;
    int pointerDisplayId = -1;
    int pointerDisplayIndex = -1;
    int primaryDisplayIndex = 0;
    for(size_t mIdx = 0; mIdx < monitors.size(); ++mIdx){
        const auto& monitor = monitors[mIdx];
        MONITORINFO mInfo{}; mInfo.cbSize = sizeof(mInfo);
        const bool isPrimary = GetMonitorInfoW(monitor.handle, &mInfo) && ((mInfo.dwFlags & MONITORINFOF_PRIMARY) != 0);
        if (isPrimary) primaryDisplayIndex = static_cast<int>(mIdx);
        const bool isPointer = hasCursor && PtInRect(&monitor.bounds, cursorPt) != FALSE;
        const int displayId = static_cast<int>(mIdx + 1);
        if (isPointer && pointerDisplayId < 0) {
            pointerDisplayId = displayId;
            pointerDisplayIndex = static_cast<int>(mIdx);
        }
        auto interop=get_activation_factory<GraphicsCaptureItem,IGraphicsCaptureItemInterop>();GraphicsCaptureItem item{nullptr};
        Require(interop->CreateForMonitor(monitor.handle,guid_of<GraphicsCaptureItem>(),put_abi(item)),"Desktop display capture is unavailable");
        auto size=item.Size();
        if(size.Width!=monitor.bounds.right-monitor.bounds.left||size.Height!=monitor.bounds.bottom-monitor.bounds.top||size.Width<1||size.Height<1||size.Width>16384||size.Height>16384)
            Fail("Desktop display capture geometry changed; take a new desktop screenshot");
        auto pixels=AcquireFrame(devices,item,[&](winrt::Windows::Graphics::SizeInt32 content){
            if(content.Width<1||content.Height<1||content.Width>size.Width||content.Height>size.Height||size.Width-content.Width>1||size.Height-content.Height>1)
                Fail("Desktop display changed during capture; take a new desktop screenshot");},"Desktop display capture did not produce a frame");
        LONG originX=monitor.bounds.left-virtualBounds.left,originY=monitor.bounds.top-virtualBounds.top;
        for(UINT row=0;row<pixels.height;row++){
            LONG y=originY+static_cast<LONG>(row);if(y<0||y>=static_cast<LONG>(canvasHeight))continue;
            LONG first=std::max<LONG>(originX,0),last=std::min<LONG>(originX+static_cast<LONG>(pixels.width),static_cast<LONG>(canvasWidth));
            if(first>=last)continue;
            std::memcpy(canvas.data()+(static_cast<size_t>(y)*canvasWidth+static_cast<size_t>(first))*4,
                pixels.pixels.data()+(static_cast<size_t>(row)*pixels.width+static_cast<size_t>(first-originX))*4,static_cast<size_t>(last-first)*4);
        }
        JsonObject display;
        display.Insert(L"id", N(displayId));
        display.Insert(L"index", N(static_cast<int>(mIdx)));
        display.Insert(L"bounds", Rectangle(monitor.bounds));
        display.Insert(L"width", N(pixels.width));
        display.Insert(L"height", N(pixels.height));
        display.Insert(L"scaleFactor", N(DisplayScaleFactor(monitor.handle)));
        display.Insert(L"isPrimary", JsonValue::CreateBooleanValue(isPrimary));
        display.Insert(L"isPointerDisplay", JsonValue::CreateBooleanValue(isPointer));
        displays.Append(display);
    }
    if (pointerDisplayId < 0 && !monitors.empty()) {
        pointerDisplayIndex = primaryDisplayIndex;
        pointerDisplayId = primaryDisplayIndex + 1;
    }
    int activeDisplayId = -1;
    if (!options.hasCrop && !monitors.empty()) {
        int selectedIdx = -1;
        if (args.HasKey(L"displayId") && args.GetNamedValue(L"displayId").ValueType() == JsonValueType::Number) {
            const int reqId = static_cast<int>(Number(args, L"displayId", 1, static_cast<double>(monitors.size())));
            selectedIdx = reqId - 1;
        } else if (args.HasKey(L"viewMode")
            && args.GetNamedValue(L"viewMode").ValueType() == JsonValueType::String
            && Text(args, L"viewMode") == L"active_display") {
            selectedIdx = pointerDisplayIndex >= 0 ? pointerDisplayIndex : primaryDisplayIndex;
        }
        if (selectedIdx >= 0 && selectedIdx < static_cast<int>(monitors.size())) {
            activeDisplayId = selectedIdx + 1;
            const RECT& mb = monitors[static_cast<size_t>(selectedIdx)].bounds;
            options.hasCrop = true;
            options.cropX = static_cast<double>(mb.left - virtualBounds.left) / static_cast<double>(canvasWidth);
            options.cropY = static_cast<double>(mb.top - virtualBounds.top) / static_cast<double>(canvasHeight);
            options.cropW = static_cast<double>(mb.right - mb.left) / static_cast<double>(canvasWidth);
            options.cropH = static_cast<double>(mb.bottom - mb.top) / static_cast<double>(canvasHeight);
        }
    }
    FrameBytes stitched;stitched.pixels=std::move(canvas);stitched.width=canvasWidth;stitched.height=canvasHeight;
    uint32_t redactedWindowCount = 0;
    struct RedactContext {
        std::vector<BYTE>* pixels;
        UINT width;
        UINT height;
        RECT virtualBounds;
        uint32_t* count;
        std::vector<RECT>* rects;
    };
    std::vector<RECT> redactedRects;
    RedactContext redactCtx{&stitched.pixels, canvasWidth, canvasHeight, virtualBounds, &redactedWindowCount, &redactedRects};
    EnumWindows([](HWND hwnd, LPARAM lparam) -> BOOL {
        if (!IsWindowVisible(hwnd) || IsIconic(hwnd)) return TRUE;
        DWORD wpid = 0;
        GetWindowThreadProcessId(hwnd, &wpid);
        if (!wpid || wpid == GetCurrentProcessId()) return TRUE;
        auto wpath = ProcessPath(wpid);
        auto wtitle = WindowTitle(hwnd);
        if (!IsPrivacyProtectedExe(wpath) && !IsPrivateBrowserWindowTitle(wtitle, wpath)) return TRUE;
        RECT wr{};
        if (FAILED(DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &wr, sizeof(wr)))) {
            if (!GetWindowRect(hwnd, &wr)) return TRUE;
        }
        auto* ctx = reinterpret_cast<RedactContext*>(lparam);
        LONG x0 = std::max<LONG>(0, wr.left - ctx->virtualBounds.left);
        LONG y0 = std::max<LONG>(0, wr.top - ctx->virtualBounds.top);
        LONG x1 = std::min<LONG>(static_cast<LONG>(ctx->width), wr.right - ctx->virtualBounds.left);
        LONG y1 = std::min<LONG>(static_cast<LONG>(ctx->height), wr.bottom - ctx->virtualBounds.top);
        if (x1 <= x0 || y1 <= y0) return TRUE;
        ctx->rects->push_back(wr);
        for (LONG y = y0; y < y1; ++y) {
            BYTE* row = ctx->pixels->data() + (static_cast<size_t>(y) * ctx->width + static_cast<size_t>(x0)) * 4;
            for (LONG x = x0; x < x1; ++x) {
                row[0] = 26; row[1] = 20; row[2] = 18; row[3] = 255;
                row += 4;
            }
        }
        (*ctx->count)++;
        return TRUE;
    }, reinterpret_cast<LPARAM>(&redactCtx));
    const bool includeCursor = !args.HasKey(L"includeCursor")
        || args.GetNamedValue(L"includeCursor").ValueType() != JsonValueType::Boolean
        || args.GetNamedBoolean(L"includeCursor");
    bool pointerRedacted = false;
    if (hasCursor) {
        for (const auto& rr : redactedRects) {
            if (PtInRect(&rr, cursorPt) != FALSE) { pointerRedacted = true; break; }
        }
    }
    bool cursorComposited = false;
    if (includeCursor && hasCursor && !pointerRedacted && PtInRect(&virtualBounds, cursorPt) != FALSE) {
        const double cursorScale = std::clamp(static_cast<double>(canvasHeight) * 0.025 / 20.0, 0.9, 2.2);
        CompositeCursorBGRA(
            stitched.pixels,
            canvasWidth,
            canvasHeight,
            static_cast<double>(cursorPt.x - virtualBounds.left),
            static_cast<double>(cursorPt.y - virtualBounds.top),
            cursorScale);
        cursorComposited = true;
    }
    HWND foreground=GetForegroundWindow();DWORD pid=0;if(foreground)GetWindowThreadProcessId(foreground,&pid);
    JsonObject value;std::wstring path=pid&&pid!=GetCurrentProcessId()?ProcessPath(pid):std::wstring{};
    std::wstring fgTitle = foreground ? WindowTitle(foreground) : std::wstring{};
    if(!path.empty()){
        auto fgApp = Identity(path,BaseName(path),pid);
        if (!fgTitle.empty()) fgApp.Insert(L"windowTitle", S(fgTitle));
        value.Insert(L"app", fgApp);
    }
    else value.Insert(L"app",JsonValue::CreateNullValue());
    if (!fgTitle.empty()) value.Insert(L"windowTitle", S(fgTitle));
    if (foreground && pid && pid != GetCurrentProcessId()) {
        value.Insert(L"foregroundWindowId", N(static_cast<double>(reinterpret_cast<UINT_PTR>(foreground))));
        RECT fgRect{};
        if (GetWindowRect(foreground, &fgRect) && fgRect.right > fgRect.left && fgRect.bottom > fgRect.top) {
            value.Insert(L"foregroundWindowBounds", Rectangle(fgRect));
        }
    }
    value.Insert(L"redactedWindowCount", N(redactedWindowCount));
    RECT appliedCrop{};
    auto encoded = ScaleAndEncode(stitched, options, &appliedCrop);
    if (options.hasCrop) {
        encoded.Insert(L"bounds", Rectangle({
            virtualBounds.left + appliedCrop.left,
            virtualBounds.top + appliedCrop.top,
            virtualBounds.left + appliedCrop.right,
            virtualBounds.top + appliedCrop.bottom
        }));
    }
    value.Insert(L"screenshot", encoded);value.Insert(L"virtualBounds",Rectangle(virtualBounds));
    value.Insert(L"displays",displays);value.Insert(L"sourceWidth",N(canvasWidth));value.Insert(L"sourceHeight",N(canvasHeight));
    if (activeDisplayId > 0) value.Insert(L"activeDisplayId", N(activeDisplayId));
    if (pointerDisplayId > 0) value.Insert(L"pointerDisplayId", N(pointerDisplayId));
    if (pointerDisplayIndex >= 0) value.Insert(L"pointerDisplayIndex", N(pointerDisplayIndex));
    if (hasCursor && !pointerRedacted) {
        JsonObject ptr;
        ptr.Insert(L"screenX", N(static_cast<double>(cursorPt.x)));
        ptr.Insert(L"screenY", N(static_cast<double>(cursorPt.y)));
        const LONG relX = cursorPt.x - virtualBounds.left;
        const LONG relY = cursorPt.y - virtualBounds.top;
        const LONG cropW = std::max<LONG>(1, appliedCrop.right - appliedCrop.left);
        const LONG cropH = std::max<LONG>(1, appliedCrop.bottom - appliedCrop.top);
        const bool inCrop = relX >= appliedCrop.left && relX < appliedCrop.right && relY >= appliedCrop.top && relY < appliedCrop.bottom;
        if (inCrop && encoded.HasKey(L"width") && encoded.HasKey(L"height")) {
            const double encW = encoded.GetNamedNumber(L"width");
            const double encH = encoded.GetNamedNumber(L"height");
            ptr.Insert(L"pixelX", N(static_cast<double>(std::llround(static_cast<double>(relX - appliedCrop.left) / static_cast<double>(cropW) * encW))));
            ptr.Insert(L"pixelY", N(static_cast<double>(std::llround(static_cast<double>(relY - appliedCrop.top) / static_cast<double>(cropH) * encH))));
            ptr.Insert(L"composited", JsonValue::CreateBooleanValue(cursorComposited));
        } else {
            ptr.Insert(L"composited", JsonValue::CreateBooleanValue(false));
        }
        value.Insert(L"pointer", ptr);
    }
    return value;
}
static JsonObject DesktopAction(const JsonObject& args) {
    auto name=Text(args,L"name");
    if(name!=L"mouse_up")Presence(args);
    if (name != L"mouse_up" && name != L"mouse_move" && IsConfirmedActionGrace(args) && args.HasKey(L"app")) {
        auto expected = args.GetNamedObject(L"app");
        if (expected.HasKey(L"pid")) {
            DWORD expectedPid = static_cast<DWORD>(Number(expected, L"pid", 1, INT32_MAX));
            HWND targetWin = nullptr;
            try { targetWin = WindowFor(expectedPid); } catch (...) { targetWin = nullptr; }
            if (targetWin) RestoreConfirmedForeground(targetWin);
        }
    }
    auto pacing=PointerPacingFromArgs(args);
    HWND beforeFg = GetForegroundWindow();
    DWORD beforeFgPid = 0;
    if (beforeFg) GetWindowThreadProcessId(beforeFg, &beforeFgPid);
    if (name != L"mouse_up" && beforeFg && beforeFgPid && beforeFgPid != GetCurrentProcessId()) {
        auto fgPath = ProcessPath(beforeFgPid);
        auto fgTitle = WindowTitle(beforeFg);
        if (IsPrivacyProtectedExe(fgPath) || IsPrivateBrowserWindowTitle(fgTitle, fgPath)) {
            Fail("Computer Use is blocked from operating this protected window for privacy and security reasons.");
        }
    }
    auto beforeLuma = (pacing.settleDelayMs <= 120 && name != L"mouse_up" && name != L"mouse_move")
        ? SampleFastLumaGrid(nullptr)
        : std::vector<uint8_t>{};
    if(name==L"click"){
        DesktopIdentity(args);GuardNoMouseHeld();POINT point=DesktopPoint(args);
        auto button=args.HasKey(L"mouse_button")?Text(args,L"mouse_button"):std::wstring(L"left");
        double duration = args.HasKey(L"duration") ? Number(args, L"duration", 0, 30) : 0.0;
        MouseClicks([&]{Presence(args);},point,button,static_cast<int>(Number(args,L"click_count",1,3)),pacing,duration);
    }else if(name==L"move"){
        DesktopIdentity(args);POINT point=DesktopPoint(args);
        MovePointerSmooth([&]{Presence(args);},point,pacing);
        std::vector<INPUT> events{Pointer(point,MOUSEEVENTF_MOVE)};Send(events);
    }else if(name==L"scroll"){
        DesktopIdentity(args);POINT point=DesktopPoint(args);LONG deltaX=0,deltaY=0;
        if(args.HasKey(L"delta_x"))deltaX=static_cast<LONG>(Number(args,L"delta_x",-12000,12000));
        if(args.HasKey(L"delta_y"))deltaY=static_cast<LONG>(Number(args,L"delta_y",-12000,12000));
        if(!deltaX&&!deltaY)Fail("The scroll needs a non-zero delta");
        std::vector<INPUT> events{Pointer(point,MOUSEEVENTF_MOVE)};
        if(deltaY)events.push_back(Pointer(point,MOUSEEVENTF_WHEEL,static_cast<DWORD>(-deltaY)));
        if(deltaX)events.push_back(Pointer(point,MOUSEEVENTF_HWHEEL,static_cast<DWORD>(deltaX)));
        Send(events);
    }else if(name==L"type_text"){
        DesktopIdentity(args);TypeCore([&]{DesktopIdentity(args);},[&]{PressCore(nullptr,[&]{DesktopIdentity(args);},L"return");},Text(args,L"text",50000,true));
    }else if(name==L"press_key"){
        DesktopIdentity(args);PressCore(nullptr,[&]{DesktopIdentity(args);},Text(args,L"key",128),args.HasKey(L"duration")?Number(args,L"duration",0,30):0);
    }else if(name==L"paste"){
        DesktopIdentity(args);PasteCore([&]{PressCore(nullptr,[&]{DesktopIdentity(args);},L"ctrl+v");},Text(args,L"text",50000,true),args.HasKey(L"format")?Text(args,L"format"):std::wstring(L"text"));
    }else if(name==L"drag"){
        DesktopIdentity(args);GuardNoMouseHeld();
        auto value=args.GetNamedValue(L"path",JsonValue::CreateNullValue());
        if(value.ValueType()!=JsonValueType::Array)Fail("The drag path is required");
        auto path=value.GetArray();
        if(path.Size()<2||path.Size()>16)Fail("The drag path needs between two and sixteen points");
        std::vector<POINT> points;
        for(uint32_t index=0;index<path.Size();index++){
            auto entry=path.GetObjectAt(index);
            if(entry.ValueType()!=JsonValueType::Object)Fail("Each drag path entry needs x and y coordinates");
            points.push_back(DesktopPoint(entry.GetObject()));}
        MovePointerSmooth([&]{Presence(args);},points.front(),pacing);
        POINT current=points.front();UINT accepted=0;
        Cleanup release{[&]{if(accepted==2){std::vector<INPUT> input{Pointer(current,MOUSEEVENTF_LEFTUP)};Send(input,true);}}};
        std::vector<INPUT> begin{Pointer(points.front(),MOUSEEVENTF_MOVE),Pointer(points.front(),MOUSEEVENTF_LEFTDOWN)};Send(begin,false,&accepted);
        for(size_t i=1;i<points.size();i++)for(int step=1;step<=pacing.dragSteps;step++){
            Check();
            Presence(args);
            current={points[i-1].x+(points[i].x-points[i-1].x)*step/pacing.dragSteps,points[i-1].y+(points[i].y-points[i-1].y)*step/pacing.dragSteps};
            std::vector<INPUT> move{Pointer(current,MOUSEEVENTF_MOVE)};Send(move);Pause(pacing.dragStepDelayMs);}
    }else if(name==L"mouse_down"){
        DesktopIdentity(args);GuardNoMouseHeld();POINT point=DesktopPoint(args);
        std::vector<INPUT> events{Pointer(point,MOUSEEVENTF_MOVE),Pointer(point,MOUSEEVENTF_LEFTDOWN)};Send(events);
    }else if(name==L"mouse_move"){
        POINT point=DesktopPoint(args);
        std::vector<INPUT> events{Pointer(point,MOUSEEVENTF_MOVE)};Send(events);
    }else if(name==L"mouse_up"){
        POINT point=DesktopPoint(args);
        std::vector<INPUT> events{Pointer(point,MOUSEEVENTF_MOVE),Pointer(point,MOUSEEVENTF_LEFTUP)};Send(events);
    }else Fail("Unknown desktop input operation");
    SettleAfterAction(nullptr, beforeLuma, beforeFg, pacing);
    JsonObject result;result.Insert(L"applied",B(true));
    if (beforeFgPid != 0 && name != L"mouse_up" && name != L"mouse_move") {
        HWND afterFg = GetForegroundWindow();
        DWORD afterFgPid = 0;
        if (afterFg) GetWindowThreadProcessId(afterFg, &afterFgPid);
        if (afterFgPid != 0 && afterFgPid != beforeFgPid) result.Insert(L"focusChanged", B(true));
    }
    return result;
}
static JsonObject ListApps() {
    JsonArray apps;std::set<DWORD> seen;for(const auto& window:AppWindows())if(seen.insert(window.pid).second){auto value=Identity(window.path,BaseName(window.path),window.pid);value.Insert(L"running",B(true));apps.Append(value);if(apps.Size()>=80)break;}
    JsonObject result;result.Insert(L"apps",apps);return result;
}
static std::string Line(size_t limit) {
    std::string text;char c;while(std::cin.get(c)){if(c=='\n')break;if(text.size()>=limit)Fail("Native input exceeds its byte limit");text.push_back(c);}return text;
}
int main() {
    _setmode(_fileno(stdin),_O_BINARY);_setmode(_fileno(stdout),_O_BINARY);std::ios::sync_with_stdio(false);started=Clock::now();
    try { init_apartment(apartment_type::multi_threaded); } catch (...) { std::cout << "{\"ok\":false,\"error\":\"Windows COM initialization failed\"}\n"; return 2; }
    JsonObject response;
    try {
        SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        auto request=JsonObject::Parse(to_hstring(Line(256*1024)));for(auto key:{L"resourceId",L"operationId",L"generation",L"sequence"})response.Insert(key,request.GetNamedValue(key));
        Text(request,L"resourceId");Text(request,L"operationId");Number(request,L"generation",1,9007199254740991);Number(request,L"sequence",1,9007199254740991);
        auto method=Text(request,L"method");
        // The escape watch is long-lived, answers in framed stdout events and
        // owns stdin itself, so the one-shot cancel reader must not start.
        if(method==L"watchEscape"){WatchEscape();return 0;}
        if(method==L"watchUserYield"){WatchUserYield(request.GetNamedObject(L"args"));return 0;}
        if(method==L"watchHistory"){WatchHistory();return 0;}
        // EOF or any later control frame cancels this one private operation. The
        // host keeps stdin open and waits for the actual process/stdio close.
        std::thread([]{try{Line(1024);}catch(...){}cancelled.store(true);}).detach();
        auto args=request.GetNamedObject(L"args");JsonObject result;
        if((method==L"action"||method==L"desktopAction")&&args.HasKey(L"duration")){
            auto opName = Text(args, L"name");
            if (opName == L"press_key") operationDeadline = std::max(operationDeadline, 13 + Number(args, L"duration", 0, 30));
            else if (opName == L"click") operationDeadline = std::max(operationDeadline, 13 + Number(args, L"duration", 0, 30) * (args.HasKey(L"click_count") ? Number(args, L"click_count", 1, 5) : 1.0));
        }
        if(method==L"capabilities"){
            InteractiveSession();
            auto automation=create_instance<IUIAutomation>(CLSID_CUIAutomation);
            result.Insert(L"version",N(1));
            result.Insert(L"supported",B(automation&&GraphicsCaptureSession::IsSupported()));
            result.Insert(L"desktop",B(true));
            result.Insert(L"clickDuration",B(true));
            result.Insert(L"secureDesktopActive",B(IsSecureDesktopActive()));
        }
        else if(method==L"resolve")result=Resolve(Text(args,L"input"));else if(method==L"activate")result=Activate(args);else if(method==L"state")result=State(args);
        else if(method==L"action")result=Action(args);else if(method==L"desktopState")result=DesktopState(args);else if(method==L"desktopAction")result=DesktopAction(args);else if(method==L"foregroundWindow")result=ForegroundWindowInfo();else if(method==L"listApps")result=ListApps();else Fail("Unknown Computer Use native method");
        Check();response.Insert(L"ok",B(true));response.Insert(L"result",result);
    }catch(const std::exception& error){response.Insert(L"ok",B(false));response.Insert(L"error",S(to_hstring(error.what())));}
    catch(const hresult_error& error){response.Insert(L"ok",B(false));response.Insert(L"error",S(L"Computer Use OS call failed (HRESULT "+std::to_wstring(static_cast<uint32_t>(error.code().value))+L")"));}
    catch(...){response.Insert(L"ok",B(false));response.Insert(L"error",S(L"Computer Use native operation failed"));}
    response.Insert(L"postedAt",N(postedAt));auto output=to_string(response.Stringify());if(output.size()>24*1024*1024)return 3;
    std::cout<<output<<'\n';std::cout.flush();return std::cout.good()?0:4;
}
