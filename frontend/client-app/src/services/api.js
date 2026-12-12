import axios from 'axios';
import { clearPrivateCache } from './smartCache';

// API Base URL - MUST be set in environment variable
const API_BASE_URL = import.meta.env.VITE_API_URL || 'https://api.goviralads.com';

if (!import.meta.env.VITE_API_URL) {
  console.warn('[API] VITE_API_URL not set, using default:', API_BASE_URL);
}

// Auth ready flag - prevents API calls before login completes
let isAuthReady = true; // Default true for page refresh with existing token

export const setAuthReady = (ready) => {
  isAuthReady = ready;
};

// Create axios instance with base configuration
const api = axios.create({
  baseURL: API_BASE_URL,
  timeout: 30000, // 30 seconds for mobile networks
  headers: {
    'Content-Type': 'application/json',
  },
  withCredentials: true // Important for CORS with credentials
});

// Request interceptor to add auth token
api.interceptors.request.use(
  (config) => {
    const token = localStorage.getItem('token');

    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    
    // For FormData, let the browser set Content-Type with correct boundary
    if (config.data instanceof FormData) {
      delete config.headers['Content-Type'];
    }
    
    return config;
  },
  (error) => {
    console.error('[API] Request error:', error.message);
    return Promise.reject(error);
  }
);

// Add response interceptor for handling 401 errors
api.interceptors.response.use(
  (response) => response,
  (error) => {
    const requestUrl = error.config?.url || 'unknown';
    const currentToken = localStorage.getItem('token');

    // One concise line, no token material: the console is readable from logcat
    // inside the Android WebView wrapper.
    console.error('[API] Request failed:', error.response?.status || error.message, requestUrl);

    if (error.response?.status === 401) {
      // IMPORTANT: Do NOT clear token or redirect for login/auth requests
      const isAuthRequest = requestUrl.includes('/auth/') || requestUrl.includes('/login');

      if (isAuthRequest) {
        // Bad credentials: keep the session untouched.
      } else if (currentToken) {
        // Only clear if token exists (prevents clearing during login race condition)
        clearPrivateCache(); // drop this client's private cached data on forced logout
        localStorage.removeItem('token');
        localStorage.removeItem('user');
        localStorage.removeItem('permissions');
        // Use setTimeout to prevent immediate redirect race condition on mobile
        if (!window.location.pathname.includes('/login')) {
          setTimeout(() => {
            window.location.href = '/login';
          }, 100);
        }
      }
      // No token + 401: anonymous request against an authed endpoint; nothing to clear.
    }
    return Promise.reject(error);
  }
);

export default api;