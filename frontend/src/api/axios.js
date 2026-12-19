import axios from 'axios';

const rawBase = (import.meta.env.VITE_API_URL || 'http://localhost:5000').replace(/\/+$/, '');
const baseURL = rawBase.endsWith('/api') ? rawBase : `${rawBase}/api`;

const API = axios.create({
  baseURL,
});

// Automatically attaches the JWT token from localStorage to every request
API.interceptors.request.use((req) => {
  const token = localStorage.getItem('arena_token');
  if (token) {
    req.headers.Authorization = `Bearer ${token}`;
  }
  return req;
});

export default API;