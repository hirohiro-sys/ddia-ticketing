export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`環境変数 ${name} を設定してください`);
  return value;
}

export function positiveNumberEnv(name: string, defaultValue: number): number {
  const value = Number(process.env[name] || defaultValue);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`環境変数 ${name} には正の数を設定してください`);
  }
  return value;
}
