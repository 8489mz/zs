export interface BuildTagOptions {
    /** Frontend package root: holds build-version.json, and git runs here
     * (any subdir of the repo resolves HEAD). Defaults to process.cwd(). */
    root?: string;
    /** Environment to read GITHUB_SHA from. Defaults to process.env.
     * Injectable so tests need no real CI env. */
    env?: NodeJS.ProcessEnv;
}
export declare function getBuildTag(options?: BuildTagOptions): string;
