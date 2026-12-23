export interface MissingSessionScanResult {
  scanned: number;
  recovered: number;
  recoveredActive: number;
  recoveredArchived: number;
  skipped: number;
  alreadyIndexed: number;
  recoveredIds: string[];
}
