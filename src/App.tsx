/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export default function App() {
  return (
    <main className="min-h-screen bg-[#faf8f4] text-[#1c1917] px-6 py-12">
      <div className="mx-auto max-w-2xl rounded-lg border border-[#e3ded4] bg-white p-8 shadow-xs">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-md bg-[#9b1c1c] text-white font-bold">
            SH
          </div>
          <div>
            <h1 className="text-xl font-bold tracking-tight">Sci-Hub DOI Opener</h1>
            <p className="text-sm text-[#6b655e]">
              Manifest V3 Browser Extension (Edge &amp; Chrome)
            </p>
          </div>
        </div>
        <p className="mt-5 text-sm leading-relaxed text-[#44403c]">
          All Manifest V3 extension files are located in the workspace root (
          <code className="rounded bg-[#f5f2eb] px-1.5 py-0.5 font-mono text-xs">manifest.json</code>,{' '}
          <code className="rounded bg-[#f5f2eb] px-1.5 py-0.5 font-mono text-xs">background.js</code>,{' '}
          <code className="rounded bg-[#f5f2eb] px-1.5 py-0.5 font-mono text-xs">content.js</code>,{' '}
          <code className="rounded bg-[#f5f2eb] px-1.5 py-0.5 font-mono text-xs">popup.html</code>,{' '}
          <code className="rounded bg-[#f5f2eb] px-1.5 py-0.5 font-mono text-xs">lib/</code>,{' '}
          <code className="rounded bg-[#f5f2eb] px-1.5 py-0.5 font-mono text-xs">icons/</code>).
        </p>
        <p className="mt-3 text-sm leading-relaxed text-[#44403c]">
          Load the root folder directly via <code className="font-mono text-xs">edge://extensions</code>{' '}
          or <code className="font-mono text-xs">chrome://extensions</code> with Developer mode enabled.
        </p>
      </div>
    </main>
  );
}
