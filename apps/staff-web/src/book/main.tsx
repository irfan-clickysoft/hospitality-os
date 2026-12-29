import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BookingPage } from './Book.js';
import { Words } from './locale.js';
import './book.css';

// The public booking page on its own: no staff session, no service worker, no staff styles or dictionary (docs/booking-page.md, step 4).
createRoot(document.getElementById('root')!).render(<StrictMode><Words><BookingPage /></Words></StrictMode>);
