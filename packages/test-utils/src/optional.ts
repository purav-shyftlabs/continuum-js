/** True when an optional dependency can be imported (`pytest.importorskip`). */
export async function canImport(spec: string): Promise<boolean> {
  try {
    await import(spec);
    return true;
  } catch {
    return false;
  }
}
