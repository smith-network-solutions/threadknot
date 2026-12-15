// Run from a Vite browser console with
// await (await import('/scripts/test-artifact-inline-browser.mjs')).testInlineArtifacts()
import React from 'react';
import { createRoot } from 'react-dom/client';
import { ArtifactPreview } from '../src/components/artifacts/ArtifactPreview';

export async function testInlineArtifacts() {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  const originalFetch = window.fetch;
  const requests = [];
  const body = 'a'.repeat(4095) + '🎉' + 'b'.repeat(20000);
  const url = URL.createObjectURL(new Blob([body]));
  window.fetch = (input, init) => {
    if (input !== url) return originalFetch(input, init);
    requests.push(new Headers(init?.headers).get('Range'));
    // Simulate a proxy ignoring the range and splitting a UTF-8 sequence.
    const bytes = new TextEncoder().encode(body);
    return Promise.resolve(new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, 4096));
        controller.enqueue(bytes.slice(4096));
        controller.close();
      },
    })));
  };
  async function render(name, sizeBytes, selector, mode = 'inline') {
    root.render(React.createElement(ArtifactPreview, {
      key: name + mode, mode, url,
      artifact: {id: name, name, relPath: name, mimeType: 'text/plain', sizeBytes, op: 'created'},
    }));
    for (let i = 0; i < 100; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      const node = host.querySelector(selector);
      if (node) return node.textContent;
    }
    throw new Error('Missing ' + selector);
  }
  try {
    await render('embedded.html', 7515917, '.artifact-document-sheet.kind-html');
    check(requests.length === 0, 'Large HTML must never load on chat restore');
    const prefix = 'a'.repeat(4095) + '…';
    for (const name of ['unknown.html', 'sample.txt', 'sample.md']) {
      const text = await render(name, 0, name.endsWith('.md') ? '.artifact-preview-markdown' : 'pre.mode-inline');
      check(requests.at(-1) === 'bytes=0-4096', 'Request a bounded preview');
      check(text === prefix, 'Bound ' + name + ' before layout, without splitting Unicode');
    }
    const full = await render('sample.txt', body.length, 'pre.mode-full', 'full');
    check(requests.at(-1) === null && full === body, 'Explicit full view keeps the entire file');
    return 'Inline HTML, text, Markdown, UTF-8 boundary, ignored range and full view passed';
  } finally {
    window.fetch = originalFetch;
    root.unmount();
    host.remove();
    URL.revokeObjectURL(url);
  }
}
