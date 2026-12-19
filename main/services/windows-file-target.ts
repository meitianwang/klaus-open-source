export function isSpecialLocalPath(path: string): boolean {
  return process.platform === 'win32' && isSpecialWindowsPath(path);
}

// Validate the original spelling before realpath, directory leases or shell calls.
// Normalising first can discard a special component that Windows would resolve.
export function isSpecialWindowsPath(path: string): boolean {
  const value = path.replaceAll('\\', '/');
  if (value.includes('\0') || /^\/+\?{1,2}\//.test(value) || /^\/{2,}\.{1,2}\//.test(value)) return true;
  const unc = value.startsWith('//');
  const tail = value.replace(/^[a-z]:\//i, '');
  if (tail.includes(':')) return true;
  const parts = tail.split('/').filter(Boolean);
  if (unc) {
    const share = parts[1]?.replace(/[. ]+$/, '');
    if (!share || /^(?:pipe|mailslot|ipc\$)$/i.test(share)) return true;
  }
  return parts.slice(unc ? 2 : 0).some(part => {
    const stem = part.split('.', 1)[0]!.trimEnd();
    return /^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|(?:com|lpt)[0-9¹²³])$/i.test(stem);
  });
}
