import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { copyFileSync, mkdtempSync, rmSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

if (process.platform !== 'darwin') {
  console.log('computer-use-helper: native application automation unavailable on this platform'); process.exit(0);
}
const directory = dirname(fileURLToPath(import.meta.url)), repo = resolve(directory, '../..');
const { values, positionals } = parseArgs({ options: { arch: { type: 'string' } }, allowPositionals: true });
const arch = values.arch ?? process.arch;
if (!['arm64', 'x64'].includes(arch) || positionals.length > 1) throw new Error('Expected an optional output directory and --arch arm64|x64');
const machine = arch === 'x64' ? 'x86_64' : 'arm64';
const output = resolve(positionals[0] ?? resolve(directory, '../artifacts/computer-use', `darwin-${arch}`));
const source = resolve(directory, 'klaus-computer-use-helper.m'), plist = resolve(directory, 'helper-info.plist');
const overlay = resolve(directory, 'companion-overlay.m'), overlayHeader = resolve(directory, 'companion-overlay.h');
const shaders = resolve(directory, 'companion-shaders.metal');
const lockscreen = resolve(directory, 'lockscreen.m'), lockscreenHeader = resolve(directory, 'lockscreen.h');
const sha = value => createHash('sha256').update(value).digest('hex');
const voiceSource = resolve(directory, 'voice-peer.m'), voicePlist = resolve(directory, 'voice-info.plist');
const fingerprint = () => sha(Buffer.concat([source, overlay, overlayHeader, shaders, lockscreen, lockscreenHeader, voiceSource, voicePlist, plist, fileURLToPath(import.meta.url)].map(file => readFileSync(file))));
const sourceHash = fingerprint(), compiler = execFileSync('xcrun', ['clang', '--version'], { encoding: 'utf8' }).trim();
mkdirSync(output, { recursive: true });
const target = resolve(output, 'klaus-computer-use-helper'), temporary = target + '.tmp';
const airPath = target + '.air', metallibPath = target + '.metallib';
let shaderSectionArgs = ['-Wl,-sectcreate,__TEXT,__companion_msl,' + shaders];
try {
  execFileSync('xcrun', ['-sdk', 'macosx', 'metal', '-c', shaders, '-o', airPath], { stdio: 'pipe' });
  execFileSync('xcrun', ['-sdk', 'macosx', 'metallib', airPath, '-o', metallibPath], { stdio: 'pipe' });
  shaderSectionArgs = ['-Wl,-sectcreate,__TEXT,__companion_mlb,' + metallibPath, '-Wl,-sectcreate,__TEXT,__companion_msl,' + shaders];
} catch {
  // MetalToolchain is an optional Xcode component; fall back to embedded MSL source when unavailable.
}
// The panel and its microphone share a process. Keep the standalone peer for
// hosts that do not own a persistent panel session.
const sdk = mkdtempSync(resolve(tmpdir(), 'voice-sdk-'));
const voiceArtifacts = {};
try {
  const archive = resolve(sdk, 'rtc.zip');
  if (process.env.KLAUS_WEBRTC_ARCHIVE) copyFileSync(process.env.KLAUS_WEBRTC_ARCHIVE, archive);
  else execFileSync('/usr/bin/curl', ['-fLsS', '--max-time', '180', '--retry', '2', '--proto', '=https',
    'https://github.com/stasel/WebRTC/releases/download/159.0.0/WebRTC-M159.xcframework.zip', '-o', archive]);
  if (sha(readFileSync(archive)) !== '34c3be7fbb40818e1f56215d58998811771692c8324d4583a1237ecc6fbaffa7') {
    throw new Error('WebRTC SDK checksum mismatch');
  }
  execFileSync('/usr/bin/unzip', ['-oq', archive, '*macos*', 'WebRTC.xcframework/LICENSE', '-d', sdk]);
  const framework = resolve(sdk, 'WebRTC.xcframework/macos-x86_64_arm64');
  execFileSync('xcrun', ['clang', '-arch', machine, '-Oz', '-DKLAUS_EMBEDDED_VOICE', '-F', framework, '-Wl,-x', '-fvisibility=hidden', '-fno-objc-msgsend-selector-stubs',
    '-flto', '-Wl,-dead_strip,-dead_strip_dylibs,-no_exported_symbols', '-fobjc-arc', '-fblocks', '-Wall', '-Wextra', '-Werror', '-mmacosx-version-min=13.0',
    '-framework', 'AppKit', '-framework', 'ApplicationServices', '-framework', 'Carbon', '-framework', 'ScreenCaptureKit', '-framework', 'CoreImage', '-framework', 'CoreMedia', '-framework', 'CoreVideo', '-framework', 'CoreAudio', '-framework', 'IOKit', '-framework', 'VideoToolbox', '-framework', 'AVFoundation', '-framework', 'Security', '-framework', 'LocalAuthentication', '-framework', 'Metal', '-framework', 'QuartzCore', '-framework', 'IOSurface',
    // Let dyld load the system glass view's SwiftUI dependency with the initial
    // image set, avoiding the extra resident cost of loading it on first display.
    '-Wl,-needed_framework,SwiftUI',
    // These public dependencies of the macOS video encoder otherwise fault in
    // separate metadata pages on first compression. No media library is opened.
    '-Wl,-needed_framework,Photos', '-Wl,-needed_framework,SoundAnalysis',
    '-Wl,-sectcreate,__TEXT,__info_plist,' + plist, ...shaderSectionArgs, source, overlay, lockscreen, voiceSource, '-o', temporary], { stdio: 'inherit' });
  try { if (existsSync(airPath)) unlinkSync(airPath); } catch {}
  try { if (existsSync(metallibPath)) unlinkSync(metallibPath); } catch {}
  const loadPath = '@loader_path/libKlausRTC.dylib';
  // A translated parent can still spawn a native compiler; verify the actual Mach-O.
  const compiled = readFileSync(temporary);
  if (compiled.length < 32 || compiled.readUInt32LE(0) !== 0xfeedfacf
    || compiled.readUInt32LE(4) !== (arch === 'x64' ? 0x1000007 : 0x100000c)) throw new Error('Compiler output architecture differs from the requested helper target');
  if (fingerprint() !== sourceHash) throw new Error('Computer Use helper source changed during compilation');
  chmodSync(temporary, 0o755);
  execFileSync('codesign', ['--force', '--sign', '-', '--timestamp=none', '--identifier', 'com.klaus.computer-use-helper', temporary], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--strict', temporary], { stdio: 'inherit' });
  const library = resolve(sdk, 'libKlausRTC.dylib');
  const peer = resolve(sdk, 'klaus-voice-peer');
  execFileSync('xcrun', ['lipo', resolve(framework, 'WebRTC.framework/WebRTC'), '-thin', machine, '-output', library]);
  execFileSync('xcrun', ['clang', '-arch', machine, '-Oz', '-fobjc-arc', '-fblocks', '-Wall', '-Wextra', '-Werror',
    '-mmacosx-version-min=13.0', '-F', framework, '-framework', 'WebRTC', '-framework', 'CoreAudio', '-framework', 'Foundation',
    '-framework', 'CoreFoundation', '-Wl,-sectcreate,__TEXT,__info_plist,' + voicePlist, voiceSource, '-o', peer], { stdio: 'inherit' });
  execFileSync('xcrun', ['install_name_tool', '-change', '@rpath/WebRTC.framework/WebRTC', loadPath, peer]);
  execFileSync('xcrun', ['install_name_tool', '-id', loadPath, library]);
  for (const file of [peer, library]) {
    execFileSync('codesign', ['--force', '--sign', '-', '--timestamp=none', file]);
    execFileSync('codesign', ['--verify', '--strict', file]);
  }
  copyFileSync(resolve(sdk, 'WebRTC.xcframework/LICENSE'), resolve(sdk, 'WebRTC-LICENSE.txt'));
  for (const name of ['klaus-voice-peer', 'libKlausRTC.dylib', 'WebRTC-LICENSE.txt']) {
    const staged = resolve(output, name + '.tmp');
    copyFileSync(resolve(sdk, name), staged);
    voiceArtifacts[name] = sha(readFileSync(staged));
  }
  if (fingerprint() !== sourceHash) throw new Error('Voice sources changed during compilation');
  for (const name of Object.keys(voiceArtifacts)) renameSync(resolve(output, name + '.tmp'), resolve(output, name));
} finally {
  rmSync(sdk, { recursive: true, force: true });
}
renameSync(temporary, target);
const manifest = { platform: process.platform, arch,
  sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(),
  sourceTreeDirty: !!execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).trim(),
  sourceSha256: sourceHash, compiler, voiceArtifacts, sha256: sha(readFileSync(target)) };
writeFileSync(target + '.json', JSON.stringify(manifest, null, 2) + '\n');
console.log(`computer-use-helper: ${target}\nsha256=${manifest.sha256}\nsourceSha256=${sourceHash}`);
