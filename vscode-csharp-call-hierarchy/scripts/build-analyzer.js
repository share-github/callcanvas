#!/usr/bin/env node
// 解析器（../cs-analyzer）を Release で publish して resources/cs-analyzer/ に置く（framework-dependent・RID 非依存）。
// 置く前に古い中身を消す（古い DLL を VSIX に残さない）。
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const project = path.resolve(root, '..', 'cs-analyzer', 'CallCanvas.CsAnalyzer', 'CallCanvas.CsAnalyzer.csproj');
const out = path.join(root, 'resources', 'cs-analyzer');

fs.rmSync(out, { recursive: true, force: true });
execFileSync('dotnet', ['publish', project, '-c', 'Release', '-o', out, '--nologo'], { stdio: 'inherit' });
// pdb は配らない。BuildHost-net472 は Windows で .NET Framework の旧形式の csproj を Visual Studio / Build Tools の MSBuild で
// 読むためのもの（約 1.7MB）なので残す（MSBuildWorkspace が Sdk の無い csproj のときに起動する）
const removePdb = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) { removePdb(p); } else if (entry.name.endsWith('.pdb')) { fs.rmSync(p); }
    }
};
removePdb(out);
console.log(`published: ${out}`);
