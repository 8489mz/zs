/* Build tag for the app-build-id meta tag (INV-SERVICE-WORKER-BUILD-MARKER): the tag
 * must change on every deploy, or the PWA update banner's dismiss key
 * (`/sw.js?v=<tag>`) never changes either and a once-dismissed banner never
 * shows again. Drives the real getBuildTag() against real temp git repos:
 * git short SHA wins over the static build-version.json file, GITHUB_SHA
 * covers a sourceless CI build, build-version.json stays as the manual
 * fallback, and the timestamp fallback is never a same-day constant. */
var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
var __generator = (this && this.__generator) || function (thisArg, body) {
    var _ = { label: 0, sent: function() { if (t[0] & 1) throw t[1]; return t[1]; }, trys: [], ops: [] }, f, y, t, g = Object.create((typeof Iterator === "function" ? Iterator : Object).prototype);
    return g.next = verb(0), g["throw"] = verb(1), g["return"] = verb(2), typeof Symbol === "function" && (g[Symbol.iterator] = function() { return this; }), g;
    function verb(n) { return function (v) { return step([n, v]); }; }
    function step(op) {
        if (f) throw new TypeError("Generator is already executing.");
        while (g && (g = 0, op[0] && (_ = 0)), _) try {
            if (f = 1, y && (t = op[0] & 2 ? y["return"] : op[0] ? y["throw"] || ((t = y["return"]) && t.call(y), 0) : y.next) && !(t = t.call(y, op[1])).done) return t;
            if (y = 0, t) op = [op[0] & 2, t.value];
            switch (op[0]) {
                case 0: case 1: t = op; break;
                case 4: _.label++; return { value: op[1], done: false };
                case 5: _.label++; y = op[1]; op = [0]; continue;
                case 7: op = _.ops.pop(); _.trys.pop(); continue;
                default:
                    if (!(t = _.trys, t = t.length > 0 && t[t.length - 1]) && (op[0] === 6 || op[0] === 2)) { _ = 0; continue; }
                    if (op[0] === 3 && (!t || (op[1] > t[0] && op[1] < t[3]))) { _.label = op[1]; break; }
                    if (op[0] === 6 && _.label < t[1]) { _.label = t[1]; t = op; break; }
                    if (t && _.label < t[2]) { _.label = t[2]; _.ops.push(op); break; }
                    if (t[2]) _.ops.pop();
                    _.trys.pop(); continue;
            }
            op = body.call(thisArg, _);
        } catch (e) { op = [6, e]; y = 0; } finally { f = t = 0; }
        if (op[0] & 5) throw op[1]; return { value: op[0] ? op[1] : void 0, done: true };
    }
};
import { describe, it, expect } from 'vitest';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getBuildTag } from './get-build-tag';
function makeTempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'zs-build-tag-'));
}
function removeDir(dir) {
    fs.rmSync(dir, { recursive: true, force: true });
}
function writeVersionFile(dir, buildId) {
    fs.writeFileSync(path.join(dir, 'build-version.json'), JSON.stringify({ date: '1010', sequence: 1, buildId: buildId }, null, 2) + '\n', 'utf8');
}
/** Real git repo in a temp dir; returns its short HEAD SHA (computed by git itself). */
function initGitRepo(dir) {
    execSync('git init -q', { cwd: dir, stdio: 'ignore' });
    execSync('git config user.email "spec@example.invalid"', { cwd: dir, stdio: 'ignore' });
    execSync('git config user.name "build-tag spec"', { cwd: dir, stdio: 'ignore' });
    fs.writeFileSync(path.join(dir, 'probe.txt'), 'probe\n', 'utf8');
    execSync('git add probe.txt', { cwd: dir, stdio: 'ignore' });
    execSync('git commit -qm probe', { cwd: dir, stdio: 'ignore' });
    return execSync('git rev-parse --short HEAD', { cwd: dir, encoding: 'utf8' }).trim();
}
function commitAgain(dir) {
    fs.writeFileSync(path.join(dir, 'probe.txt'), 'probe-changed\n', 'utf8');
    execSync('git add probe.txt', { cwd: dir, stdio: 'ignore' });
    execSync('git commit -qm probe-2', { cwd: dir, stdio: 'ignore' });
    return execSync('git rev-parse --short HEAD', { cwd: dir, encoding: 'utf8' }).trim();
}
describe('getBuildTag', function () {
    it('returns the git short SHA, never the static build-version.json id', function () {
        var dir = makeTempDir();
        try {
            var sha = initGitRepo(dir);
            // The stale file is present exactly as in the repo (1010-0001, last
            // bumped 2026-10-10, never bumped by any workflow): it must lose.
            writeVersionFile(dir, '1010-0001');
            expect(getBuildTag({ root: dir, env: {} })).toBe(sha);
            expect(getBuildTag({ root: dir, env: {} })).not.toBe('1010-0001');
        }
        finally {
            removeDir(dir);
        }
    });
    it('changes when the commit changes: two deploys, two tags', function () {
        var dir = makeTempDir();
        try {
            var first = initGitRepo(dir);
            writeVersionFile(dir, '1010-0001');
            var second = commitAgain(dir);
            expect(second).not.toBe(first);
            expect(getBuildTag({ root: dir, env: {} })).toBe(second);
        }
        finally {
            removeDir(dir);
        }
    });
    it('falls back to GITHUB_SHA when there is no git repo', function () {
        var dir = makeTempDir();
        try {
            var full = 'abcdef1234567890abcdef1234567890abcdef12';
            expect(getBuildTag({ root: dir, env: { GITHUB_SHA: full } })).toBe('abcdef1');
        }
        finally {
            removeDir(dir);
        }
    });
    it('falls back to build-version.json when neither git nor GITHUB_SHA exists', function () {
        var dir = makeTempDir();
        try {
            writeVersionFile(dir, '1010-0001');
            expect(getBuildTag({ root: dir, env: {} })).toBe('1010-0001');
        }
        finally {
            removeDir(dir);
        }
    });
    it('ignores a malformed GITHUB_SHA and a buildId-less version file', function () {
        var dir = makeTempDir();
        try {
            fs.writeFileSync(path.join(dir, 'build-version.json'), JSON.stringify({ date: '1010', sequence: 1 }, null, 2), 'utf8');
            var tag = getBuildTag({ root: dir, env: { GITHUB_SHA: 'not-a-sha!!' } });
            expect(tag).toMatch(/^\d{4}-\d{9}$/);
            expect(tag).not.toContain('-0001');
        }
        finally {
            removeDir(dir);
        }
    });
    it('timestamp fallback is unique per build, never a same-day constant', function () { return __awaiter(void 0, void 0, void 0, function () {
        var dir, first, second;
        return __generator(this, function (_a) {
            switch (_a.label) {
                case 0:
                    dir = makeTempDir();
                    _a.label = 1;
                case 1:
                    _a.trys.push([1, , 3, 4]);
                    first = getBuildTag({ root: dir, env: {} });
                    expect(first).toMatch(/^\d{4}-\d{9}$/);
                    expect(first).not.toContain('-0001');
                    // Millisecond resolution: a 2ms gap guarantees a different tag.
                    return [4 /*yield*/, new Promise(function (resolve) { return setTimeout(resolve, 2); })];
                case 2:
                    // Millisecond resolution: a 2ms gap guarantees a different tag.
                    _a.sent();
                    second = getBuildTag({ root: dir, env: {} });
                    expect(second).not.toBe(first);
                    return [3 /*break*/, 4];
                case 3:
                    removeDir(dir);
                    return [7 /*endfinally*/];
                case 4: return [2 /*return*/];
            }
        });
    }); });
    it('vite.config.ts wires the real tag into the app-build-id meta tag', function () {
        var configPath = path.join(__dirname, '..', 'vite.config.ts');
        var config = fs.readFileSync(configPath, 'utf8');
        expect(config).toContain("from './scripts/get-build-tag'");
        expect(config).toContain("name: 'app-build-id'");
        expect(config).toContain('content: getBuildTag(');
        // Never inlined into a JS bundle again: that renamed 361 asset
        // files per deploy through the entry-hash cascade.
        expect(config).not.toContain('__APP_BUILD_ID__');
        // The config no longer reads the static file itself: the tag comes from
        // git/CI, so a stale build-version.json cannot freeze the marker again.
        expect(config).not.toContain('build-version.json');
        // Prompt behaviour is untouched by the marker change.
        expect(config).toContain("registerType: 'prompt'");
        expect(config).toContain('injectRegister: false');
    });
    it('records the invariant exactly once', function () {
        // Sibling guards count their own ids by substring and demand exactly
        // one hit, so this entry names no other INV- id anywhere in its prose.
        var invariantsPath = path.join(__dirname, '..', '..', 'ARCHITECTURE_INVARIANTS.md');
        var content = fs.readFileSync(invariantsPath, 'utf8');
        expect(content.match(/INV-SERVICE-WORKER-BUILD-MARKER/g) || []).toHaveLength(1);
        expect(content).toContain('get-build-tag.spec.ts');
    });
});
