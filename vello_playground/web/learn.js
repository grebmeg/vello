// Copyright 2026 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

// The guide: turns each scene into a live example, and marks the current chapter in the
// contents.

import { mountExample } from './scene.js';

for (const script of document.querySelectorAll('script[type="text/x-vello-scene"]')) {
  mountExample(script.parentElement);
}

const links = new Map([...document.querySelectorAll('.toc a')].map((a) => [a.hash.slice(1), a]));
const visible = new Set();
const chapters = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (entry.isIntersecting) visible.add(entry.target.id);
    else visible.delete(entry.target.id);
  }
  const current = [...links.keys()].find((id) => visible.has(id));
  for (const [id, link] of links) link.classList.toggle('current', id === current);
}, { rootMargin: '-60px 0px -50% 0px' });
for (const id of links.keys()) chapters.observe(document.getElementById(id));
