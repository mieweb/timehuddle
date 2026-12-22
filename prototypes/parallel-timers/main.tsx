import './prototype.css';

import { ToastProvider } from '@mieweb/ui';
import { brands, generateBrandCSS } from '@mieweb/ui/brands';
import React from 'react';
import { createRoot } from 'react-dom/client';

import { App } from './App';

// The app's default brand (WebChart orange), injected as main.tsx does.
void brands.webchart().then((config) => {
  const style = document.createElement('style');
  style.id = 'mieweb-brand-override';
  style.textContent = generateBrandCSS(config);
  document.head.appendChild(style);
});

createRoot(document.getElementById('root')!).render(
  <ToastProvider position="bottom-right">
    <App />
  </ToastProvider>,
);
