// IMAP and SMTP use implicit TLS except on the standard explicit upgrade ports.
const domains: Record<string, string> = {
  'qq.com': 'qq.com', 'foxmail.com': 'qq.com', '163.com': '163.com', '126.com': '126.com',
  'yeah.net': 'yeah.net', 'aliyun.com': 'aliyun.com', 'gmail.com': 'gmail.com',
  'googlemail.com': 'gmail.com', 'exmail.qq.com': 'exmail.qq.com', 'qiye.aliyun.com': 'qiye.aliyun.com',
};

export function emailSettings(input: Record<string, unknown>) {
  const address = String(input.EMAIL_ADDRESS ?? '').trim();
  if (!/^[\w.+%-]+@[\w.-]+\.[a-z]{2,}$/i.test(address) || address.length > 254) throw new Error('Enter a valid email address');
  const domain = address.split('@')[1]!.toLowerCase();
  const provider = input.EMAIL_PROVIDER || 'auto';
  let suffix: string | undefined;
  if (provider === 'auto' && Object.hasOwn(domains, domain)) suffix = domains[domain];
  else if (provider === 'tencent') suffix = 'exmail.qq.com';
  else if (provider === 'aliyun') suffix = 'qiye.aliyun.com';
  else if (provider !== 'custom') throw new Error('Choose a business email provider or custom servers');
  const host = (protocol: string) => {
    const name = suffix ? `${protocol}.${suffix}` : String(input[`EMAIL_${protocol.toUpperCase()}_HOST`] ?? '').trim().toLowerCase();
    if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(name) || name.length > 253 || name.includes('..')) throw new Error('Invalid email server hostname');
    return name;
  };
  const port = (raw: unknown, fallback: number) => {
    if (suffix || raw === undefined) return String(fallback);
    if (!/^\d{1,5}$/.test(String(raw)) || Number(raw) < 1 || Number(raw) > 65535) throw new Error('Invalid email server port');
    return String(Number(raw));
  };
  return {
    EMAIL_ADDRESS: address, EMAIL_PROVIDER: String(provider),
    EMAIL_IMAP_HOST: host('imap'), EMAIL_IMAP_PORT: port(input.EMAIL_IMAP_PORT, 993),
    EMAIL_SMTP_HOST: host('smtp'), EMAIL_SMTP_PORT: port(input.EMAIL_SMTP_PORT, 465),
  };
}
