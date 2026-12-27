/**
 * The ONE build-id reader. The id (deployed commit short SHA) is injected
 * at build time into index.html as <meta name="app-build-id"> by the
 * app-build-id-meta plugin in vite.config.ts — never into a JS bundle:
 * inlining it renamed 361 asset files per deploy through the entry-hash
 * cascade. The meta describes the page that was loaded, so an old open
 * page keeps its old id after a new deploy, which is what the update
 * banner comparison and error reports need.
 */
export function readBuildId(doc: Document = document): string | null {
  try {
    const content = doc
      .querySelector('meta[name="app-build-id"]')
      ?.getAttribute("content")
      ?.trim();
    return content ? content : null;
  } catch {
    return null;
  }
}

export function appBuildId(doc: Document = document): string {
  return readBuildId(doc) ?? "dev";
}
