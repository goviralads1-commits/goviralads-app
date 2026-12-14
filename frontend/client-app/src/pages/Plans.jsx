import React, { useState, useEffect, useLayoutEffect, useCallback, useRef } from 'react';
import { useNavigate, useLocation, useSearchParams } from 'react-router-dom';
import Header from '../components/Header';
import api from '../services/api';
import DOMPurify from 'dompurify';
import { useCart } from '../context/CartContext';
import { isAuthenticated } from '../services/authService';
import { readCache, readCacheEntry, cachedFetch, invalidate } from '../services/smartCache';
import { prefetchPlan, planDetailCacheKey, PLAN_DETAIL_FRESH_MS } from '../services/planCache';
import { usePlanAlerts, hydratePlanAlert, setPlanAlertSubscribed, hasPlanAlertState } from '../services/planAlerts';
import { bookingUnavailableLabel } from '../utils/bookingLabel';
import { buildPlanInquiryLink } from '../utils/whatsappInquiry';
import PlanChatModal from '../components/PlanChatModal';
import MediaFrame, { planMediaFit, PLAN_MEDIA_BACKGROUND } from '../components/MediaFrame';


// Helper: Extract video thumbnail URL
const getVideoThumbnail = (url) => {
  if (!url) return null;
  
  // YouTube: youtube.com/watch?v= or youtu.be/
  const ytMatch = url.match(/(?:youtube\.com\/(?:watch\?v=|embed\/)|youtu\.be\/)([\w-]{11})/);
  if (ytMatch) {
    return `https://img.youtube.com/vi/${ytMatch[1]}/hqdefault.jpg`;
  }
  
  // Cloudinary video: /video/upload/ → convert to thumbnail
  if (url.includes('/video/upload/')) {
    return url.replace('/video/upload/', '/video/upload/so_0/').replace(/\.(mp4|webm|mov|avi)$/i, '.jpg');
  }
  
  // Vimeo: Extract ID and use vumbnail service
  const vimeoMatch = url.match(/vimeo\.com\/(\d+)/);
  if (vimeoMatch) {
    return `https://vumbnail.com/${vimeoMatch[1]}.jpg`;
  }
  
  return null;
};

// Helper: Get display URL for media
const getMediaDisplayUrl = (media) => {
  if (!media?.url) return null;
  if (media.type === 'video') {
    return getVideoThumbnail(media.url);
  }
  return media.url;
};

const Plans = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const urlCategory = searchParams.get('category');
  const { addToCart, removeFromCart, updateCartItemQuantity, getCartItemQuantity, isInCart, cartCount } = useCart();
  
  // Restore state from navigation (back from plan detail)
  const restoredCategory = location.state?.category || sessionStorage.getItem('plans_category');
  const restoredScrollY = location.state?.scrollY || Number(sessionStorage.getItem('plans_scrollY')) || null;
  
  const [plans, setPlans] = useState([]);
  const [categories, setCategories] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [toast, setToast] = useState(null);
  
  // Filters & View
  const [selectedCategory, setSelectedCategory] = useState(restoredCategory || urlCategory || 'ALL');
  const [viewMode, setViewMode] = useState('grid');
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  // Search is collapsed by default; the header icon button expands it
  const [searchOpen, setSearchOpen] = useState(false);
  const searchInputRef = useRef(null);
  
  // Debounce search query
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(searchQuery);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchQuery]);
  
  // Media carousel state
  const [activeMediaIndex, setActiveMediaIndex] = useState({});

  // Admin-configured WhatsApp number for the "Inquire on WhatsApp" plan buttons.
  // Fetched fresh on mount so an admin change is picked up on the next visit; if it
  // cannot be loaded the button simply stays hidden (never a dead/blank link).
  const [inquiryNumber, setInquiryNumber] = useState('');
  // WhatsApp plan inquiry is hidden unless an admin explicitly enabled it.
  const [whatsappEnabled, setWhatsappEnabled] = useState(false);
  // Plan Support Chat modal target (authenticated clients only).
  const [chatPlan, setChatPlan] = useState(null);
  // Notify Me state for the EXISTING availability subscription. It lives in one
  // shared, client-scoped store, so the card and the Plan Detail always agree.
  const { isSubscribed: isPlanAlertSubscribed } = usePlanAlerts();
  const [alertBusyId, setAlertBusyId] = useState(null);
  // Full plans whose Notify Me state is still being read from the existing
  // detail endpoint. While a plan is in here the card must not claim OFF —
  // an unknown state is not the same as an unsubscribed one.
  const [resolvingAlertIds, setResolvingAlertIds] = useState(() => new Set());
  useEffect(() => {
    let active = true;
    api.get('/public/agency-info')
      .then((res) => {
        if (!active) return;
        setInquiryNumber(res.data?.planInquiryWhatsApp || '');
        setWhatsappEnabled(Boolean(res.data?.planInquiryWhatsAppEnabled));
      })
      .catch(() => {});
    return () => { active = false; };
  }, []);

  // Open Plan Support Chat for a plan: authenticated clients open the modal in
  // place; logged-out visitors are sent to login and returned to that plan's
  // detail page with ?chat=1 so the conversation opens automatically after sign-in.
  const handleOpenChat = (plan) => {
    const id = plan.id || plan._id;
    if (isAuthenticated()) {
      // Reuse the single modal instance; bumping the nonce re-surfaces this
      // plan's conversation when it is already minimized (no duplicate modal).
      setChatPlan((prev) => ({ id, title: plan.title, openNonce: (prev?.openNonce || 0) + 1 }));
    } else {
      sessionStorage.setItem('plans_category', selectedCategory);
      sessionStorage.setItem('intendedUrl', `/plans/${id}?chat=1`);
      navigate('/login');
    }
  };

  // ON/OFF for this exact plan through the existing availability-subscription
  // API. The subscription is always resolved server-side from the token, so a
  // card can never enroll another client or another plan.
  const handleTogglePlanAlert = async (plan, event) => {
    event?.stopPropagation();
    const planId = plan?.id || plan?._id;
    if (!planId) return;
    if (!isAuthenticated()) {
      sessionStorage.setItem('plans_category', selectedCategory);
      sessionStorage.setItem('plans_scrollY', String(window.scrollY));
      sessionStorage.setItem('intendedUrl', `/plans/${planId}`);
      navigate('/login');
      return;
    }
    if (alertBusyId) return;
    const next = !isPlanAlertSubscribed(planId);
    setAlertBusyId(planId);
    try {
      const response = await api.post(`/client/plans/${planId}/availability-subscription`, { enabled: next });
      const subscribed = response.data?.subscription?.subscribed === true;
      setPlanAlertSubscribed(planId, subscribed);
      // The Plan Detail reads the cached plan payload: drop it so the new
      // choice is visible there immediately instead of after a refresh.
      invalidate(planDetailCacheKey(planId, true));
      setToast({
        type: 'success',
        message: subscribed
          ? "You'll get one alert when a slot opens for this plan."
          : 'Availability alerts turned off for this plan.',
      });
    } catch (err) {
      setToast({ type: 'error', message: err.response?.data?.error || 'Could not update your notification setting.' });
    } finally {
      setAlertBusyId(null);
      setTimeout(() => setToast(null), 3500);
    }
  };

  // Update from URL param changes (only override if URL explicitly sets category)
  useEffect(() => {
    if (urlCategory) {
      setSelectedCategory(urlCategory);
      // Clear saved restore since URL is explicitly setting category
      sessionStorage.removeItem('plans_category');
    }
  }, [urlCategory]);

  // Latest in-flight marketplace request key. Category/search changes fire a new
  // fetch while an older one may still be pending; this ref lets the newest
  // request win so a slow older response can never clobber the current view.
  const latestRequestKeyRef = useRef(null);

  const fetchData = useCallback(async () => {
    // Smart Data Persistence: the marketplace is cached per filter combination so
    // a revisit (or returning from a plan detail) paints instantly. Keys are
    // identity-scoped by smartCache, so guest and client catalogs never mix.
    const authed = isAuthenticated();
    const key = `client::plans::v1::${authed ? 'auth' : 'guest'}::${selectedCategory}::${debouncedSearch}`;
    latestRequestKeyRef.current = key; // mark this as the newest request
    const params = {
      categoryId: selectedCategory !== 'ALL' ? selectedCategory : undefined,
      search: debouncedSearch || undefined
    };
    const plansBase = authed ? '/client/plans' : '/public/plans';
    const catsBase = authed ? '/client/categories' : '/public/categories';
    // cachedFetch transparently retries idempotent GETs on a cold-start timeout,
    // so the marketplace still loads while the free-tier backend spins up.
    const buildPlansPayload = async () => {
      const [plansRes, categoriesRes] = await Promise.all([
        api.get(plansBase, { params }),
        api.get(catsBase).catch(() => ({ data: { categories: [] } }))
      ]);
      return { plans: plansRes.data.plans || [], categories: categoriesRes.data.categories || [] };
    };
    const applyPlansPayload = (p) => {
      if (!p) return;
      setPlans(p.plans || []);
      setCategories(p.categories || []);
      setError(null);
    };

    const cached = readCache(key);
    if (cached) { applyPlansPayload(cached); setLoading(false); }
    try {
      const fresh = await cachedFetch(key, buildPlansPayload);
      // Ignore a superseded response: only the newest request may paint the screen.
      if (latestRequestKeyRef.current === key) applyPlansPayload(fresh);
    } catch (err) {
      // A newer category/search fetch already owns the UI — let it handle state.
      if (latestRequestKeyRef.current !== key) return;
      // Retain cached data on refresh failure with a subtle notice; only surface
      // the hard error when there is nothing usable on screen.
      if (cached) {
        setToast({ type: 'error', message: 'Showing saved plans — could not refresh.' });
        setTimeout(() => setToast(null), 3000);
      } else {
        setError(err.response?.data?.error || 'Failed to load marketplace');
      }
    } finally {
      if (latestRequestKeyRef.current === key) setLoading(false);
    }
  }, [selectedCategory, debouncedSearch]);

  // useLayoutEffect hydrates the cached catalog synchronously before the browser
  // paints, so a revisit (or returning from a plan detail) shows saved plans
  // immediately instead of flashing a skeleton. Revalidation still runs after.
  useLayoutEffect(() => {
    setLoading(true);
    fetchData();
  }, [fetchData]);

  // Warm the Plan View for the first few cards while the browser is idle, so the
  // first tap opens instantly. Intent prefetching (hover/touch below) covers the
  // rest. Uses the existing SWR cache and never downloads full media.
  useEffect(() => {
    if (loading || !plans.length) return;
    const warm = () => {
      plans.slice(0, 3).forEach((p) => prefetchPlan(p.id || p._id));
    };
    if (typeof window.requestIdleCallback === 'function') {
      const idleId = window.requestIdleCallback(warm, { timeout: 2500 });
      return () => window.cancelIdleCallback?.(idleId);
    }
    const timer = setTimeout(warm, 1200);
    return () => clearTimeout(timer);
  }, [loading, plans]);

  // The marketplace payload does not carry the Notify Me flag, so resolve it for
  // EVERY full plan from the SAME detail cache/endpoint the Plan Detail uses
  // (already deduped and retried by the SWR layer). There is no cap: a full plan
  // whose state was not read would otherwise show OFF to a client who is in fact
  // subscribed. Requests run three at a time so a long list cannot flood the API,
  // and a resolved choice is never overwritten by this background pass.
  useEffect(() => {
    if (!isAuthenticated()) return undefined;
    const pending = plans
      .filter((p) => p.booking?.available === false && !hasPlanAlertState(p.id || p._id))
      .map((p) => p.id || p._id)
      .filter(Boolean);
    if (!pending.length) return undefined;
    let cancelled = false;
    setResolvingAlertIds(new Set(pending));
    const settled = (planId) => {
      if (cancelled) return;
      setResolvingAlertIds((prev) => {
        if (!prev.has(planId)) return prev;
        const next = new Set(prev);
        next.delete(planId);
        return next;
      });
    };
    const queue = [...pending];
    const resolveOne = async () => {
      while (!cancelled && queue.length) {
        const planId = queue.shift();
        try {
          const key = planDetailCacheKey(planId, true);
          const entry = readCacheEntry(key);
          if (entry?.value?.plan) hydratePlanAlert(planId, entry.value.plan, { onlyIfUnknown: true });
          if (entry && Date.now() - entry.ts < PLAN_DETAIL_FRESH_MS) {
            settled(planId);
            continue;
          }
          const fresh = await cachedFetch(key, async () => {
            const response = await api.get(`/client/plans/${planId}`);
            return { plan: response.data.plan };
          });
          if (cancelled) return;
          hydratePlanAlert(planId, fresh?.plan, { onlyIfUnknown: true });
        } catch {
          // The read failed: fall back to OFF, where an ON toggle still POSTs the
          // choice and the server becomes the authority again.
        }
        settled(planId);
      }
    };
    Promise.all(Array.from({ length: Math.min(3, queue.length) }, resolveOne));
    return () => { cancelled = true; };
  }, [plans]);

  // Restore scroll position after plans load (from back navigation)
  const scrollRestored = useRef(false);
  useEffect(() => {
    if (!loading && restoredScrollY && !scrollRestored.current) {
      scrollRestored.current = true;
      requestAnimationFrame(() => {
        window.scrollTo(0, restoredScrollY);
      });
      // Clear sessionStorage after successful restore
      sessionStorage.removeItem('plans_category');
      sessionStorage.removeItem('plans_scrollY');
    }
  }, [loading, restoredScrollY]);

  const [quantities, setQuantities] = useState({});
  
  const handleQuantityChange = (planId, newQuantity) => {
    if (newQuantity <= 0) {
      // If quantity becomes 0, remove from cart and reset quantity state
      removeFromCart(planId);
      setQuantities(prev => {
        const newQuantities = {...prev};
        delete newQuantities[planId];
        return newQuantities;
      });
    } else {
      updateCartItemQuantity(planId, newQuantity);
      setQuantities(prev => ({
        ...prev,
        [planId]: newQuantity
      }));
    }
  };
  
  const handleAddToCart = (plan, e) => {
    e.stopPropagation();
    const currentQuantity = getCartItemQuantity(plan.id || plan._id);
    if (currentQuantity === 0) {
      // First time adding, initialize with quantity 1
      addToCart({
        id: plan.id || plan._id,
        title: plan.title,
        offerPrice: plan.offerPrice,
        creditCost: plan.creditCost,
        price: plan.offerPrice ?? plan.creditCost ?? 0,
        upiPrice: plan.upiPrice ?? null,
        originalPrice: plan.originalPrice,
        icon: plan.icon,
        featureImage: plan.featureImage,
        categoryName: plan.categoryName,
      }, 1);
      setQuantities(prev => ({
        ...prev,
        [plan.id || plan._id]: 1
      }));
    } else {
      // Quantity already exists, increment
      handleQuantityChange(plan.id || plan._id, currentQuantity + 1);
    }
    setToast({ type: 'success', message: 'Added to cart!' });
    setTimeout(() => setToast(null), 2000);
  };


  const formatCountdown = (dateStr) => {
    if (!dateStr) return null;
    const date = new Date(dateStr);
    const now = new Date();
    if (date <= now) return null;
    const days = Math.floor((date - now) / (1000 * 60 * 60 * 24));
    const hours = Math.floor(((date - now) % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
    if (days > 0) return `${days}d ${hours}h`;
    return `${hours}h left`;
  };

  const getVideoEmbedUrl = (url) => {
    if (!url) return null;
    const ytMatch = url.match(/(?:youtube\.com\/(?:[^\/]+\/.+\/|(?:v|e(?:mbed)?)\/|.*[?&]v=)|youtu\.be\/)([^"&?\/\s]{11})/);
    if (ytMatch) return `https://www.youtube.com/embed/${ytMatch[1]}`;
    return url;
  };

  // Skeleton Loader - Premium Grid
  if (loading) {
    return (
      <div style={{ minHeight: '100vh', backgroundColor: '#f8f9fa' }}>
        <Header />
        <div style={{ maxWidth: '960px', margin: '0 auto', padding: '20px 16px', paddingBottom: '100px' }}>
          {/* Category Skeleton */}
          <div style={{ display: 'flex', gap: '12px', marginBottom: '24px', overflowX: 'auto', paddingBottom: '8px' }}>
            {[1, 2, 3, 4, 5].map(i => (
              <div key={i} style={{ width: '100px', height: '44px', backgroundColor: '#e9ecef', borderRadius: '22px', flexShrink: 0, animation: 'shimmer 1.5s infinite' }} />
            ))}
          </div>
          {/* Grid Skeleton */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '16px' }}>
            {[1, 2, 3, 4, 5, 6].map(i => (
              <div key={i} style={{ backgroundColor: '#fff', borderRadius: '20px', overflow: 'hidden', boxShadow: '0 2px 12px rgba(0,0,0,0.06)' }}>
                <div style={{ width: '100%', aspectRatio: '1 / 1', borderRadius: 'inherit', backgroundColor: '#e9ecef', animation: 'shimmer 1.5s infinite' }} />
                <div style={{ padding: '16px' }}>
                  <div style={{ width: '80%', height: '16px', backgroundColor: '#e9ecef', borderRadius: '8px', marginBottom: '10px', animation: 'shimmer 1.5s infinite' }} />
                  <div style={{ width: '50%', height: '20px', backgroundColor: '#e9ecef', borderRadius: '8px', marginBottom: '12px', animation: 'shimmer 1.5s infinite' }} />
                  <div style={{ width: '100%', height: '44px', backgroundColor: '#e9ecef', borderRadius: '12px', animation: 'shimmer 1.5s infinite' }} />
                </div>
              </div>
            ))}
          </div>
        </div>
        <style>{`
          @keyframes shimmer {
            0% { opacity: 1; }
            50% { opacity: 0.5; }
            100% { opacity: 1; }
          }
        `}</style>
      </div>
    );
  }

  // Error State
  if (error && plans.length === 0) {
    return (
      <div style={{ minHeight: '100vh', backgroundColor: '#f8f9fa' }}>
        <Header />
        <div style={{ maxWidth: '400px', margin: '0 auto', padding: '80px 24px', textAlign: 'center' }}>
          <div style={{ width: '80px', height: '80px', borderRadius: '50%', backgroundColor: '#fff5f5', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 24px' }}>
            <span style={{ fontSize: '36px' }}>😔</span>
          </div>
          <h2 style={{ fontSize: '20px', fontWeight: '700', color: '#1a1a2e', marginBottom: '12px' }}>Something went wrong</h2>
          <p style={{ fontSize: '15px', color: '#6c757d', marginBottom: '28px' }}>{error}</p>
          <button onClick={() => { setLoading(true); setError(null); fetchData(); }} style={{ padding: '14px 32px', backgroundColor: '#28a745', color: '#fff', fontSize: '15px', fontWeight: '600', borderRadius: '14px', border: 'none', cursor: 'pointer' }}>
            Try Again
          </button>
        </div>
      </div>
    );
  }

  return (
    <div style={{ 
      minHeight: '100vh', 
      backgroundColor: '#f5f7fa', 
      fontFamily: "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif", 
      paddingBottom: '100px'
    }}>
      <Header />
      
      {/* Toast */}
      {toast && (
        <div style={{ 
          position: 'fixed', top: '80px', left: '50%', transform: 'translateX(-50%)', 
          background: toast.type === 'error' ? 'linear-gradient(135deg, #ef4444 0%, #dc2626 100%)' : 'linear-gradient(135deg, #10b981 0%, #059669 100%)', 
          color: '#fff', padding: '14px 28px', borderRadius: '14px', 
          fontSize: '14px', fontWeight: '600', boxShadow: '0 8px 32px rgba(0,0,0,0.2)', zIndex: 1000 
        }}>
          {toast.message}
        </div>
      )}
      
      {/* Main Layout: Left Category Rail + Right Content (Admin Pattern) */}
      <div className="plans-layout" style={{ display: 'flex', maxWidth: '1400px', margin: '0 auto' }}>
        
        {/* LEFT VERTICAL CATEGORY RAIL - Sticky Position */}
        <div className="category-rail" style={{ 
          width: '100px', minWidth: '100px', maxWidth: '100px',
          backgroundColor: '#ffffff', 
          borderRight: '1px solid #eef2f6',
          position: 'sticky', 
          top: '60px',
          alignSelf: 'flex-start',
          height: 'fit-content',
          maxHeight: 'calc(100vh - 80px)',
          overflowY: 'auto',
          paddingTop: '20px', 
          paddingBottom: '20px',
          scrollbarWidth: 'none', 
          msOverflowStyle: 'none',
          boxShadow: '4px 0 24px rgba(0,0,0,0.03)'
        }}>
          {/* All Category Tab */}
          <div
            onClick={() => setSelectedCategory('ALL')}
            style={{
              display: 'flex', flexDirection: 'column', alignItems: 'center',
              padding: '16px 10px', margin: '0 8px 14px', borderRadius: '18px',
              cursor: 'pointer', transition: 'all 0.3s cubic-bezier(0.4, 0, 0.2, 1)',
              background: selectedCategory === 'ALL' ? 'linear-gradient(135deg, #f0f9ff 0%, #e0f2fe 100%)' : 'transparent',
              boxShadow: selectedCategory === 'ALL' ? '0 4px 20px rgba(59, 130, 246, 0.2), inset 0 0 0 2px rgba(59, 130, 246, 0.3)' : 'none',
              transform: selectedCategory === 'ALL' ? 'scale(1.02)' : 'scale(1)'
            }}
          >
            <div className="cat-icon" style={{ 
              width: '52px', height: '52px', borderRadius: '16px',
              background: selectedCategory === 'ALL' ? 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)' : '#f1f5f9',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              marginBottom: '8px', transition: 'all 0.25s',
              boxShadow: selectedCategory === 'ALL' ? '0 6px 20px rgba(59, 130, 246, 0.35)' : '0 2px 8px rgba(0,0,0,0.04)'
            }}>
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke={selectedCategory === 'ALL' ? '#fff' : '#64748b'} strokeWidth="2">
                <path d="M4 6h16M4 12h16M4 18h16" strokeLinecap="round" />
              </svg>
            </div>
            <span style={{ 
              fontSize: '11px', fontWeight: '600', textAlign: 'center',
              color: selectedCategory === 'ALL' ? '#1e40af' : '#475569',
              lineHeight: 1.2, letterSpacing: '0.01em'
            }}>All</span>
            <span style={{ 
              fontSize: '10px', fontWeight: '700', marginTop: '3px',
              color: selectedCategory === 'ALL' ? '#3b82f6' : '#94a3b8',
              backgroundColor: selectedCategory === 'ALL' ? 'rgba(59, 130, 246, 0.1)' : 'rgba(0,0,0,0.04)',
              padding: '2px 8px', borderRadius: '10px'
            }}>{categories.find(c => c.id === 'ALL')?.planCount ?? plans.length}</span>
          </div>
          
          {/* Dynamic Category Tabs - Filter out duplicate "All" */}
          {categories
            .filter(cat => cat.name && cat.name.toLowerCase() !== 'all')
            .map(cat => {
            const catId = cat.id || cat._id;
            const count = cat.planCount || 0;
            const isSelected = selectedCategory === catId;
            const themeColor = cat.color || '#6366f1';
            
            return (
              <div
                key={catId}
                onClick={() => setSelectedCategory(catId)}
                style={{
                  display: 'flex', flexDirection: 'column', alignItems: 'center',
                  padding: '16px 10px', margin: '0 8px 14px', borderRadius: '18px',
                  cursor: 'pointer', transition: 'all 0.3s cubic-bezier(0.4, 0, 0.2, 1)',
                  backgroundColor: isSelected ? `${themeColor}12` : 'transparent',
                  boxShadow: isSelected ? `0 4px 20px ${themeColor}25, inset 0 0 0 2px ${themeColor}35` : 'none',
                  transform: isSelected ? 'scale(1.02)' : 'scale(1)'
                }}
              >
                <div className="cat-icon" style={{ 
                  width: '52px', height: '52px', borderRadius: '16px',
                  backgroundColor: isSelected ? themeColor : '#f1f5f9',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  marginBottom: '8px', overflow: 'hidden', transition: 'all 0.25s',
                  boxShadow: isSelected ? `0 6px 20px ${themeColor}40` : '0 2px 8px rgba(0,0,0,0.04)',
                  border: cat.image && !isSelected ? '2px solid #e2e8f0' : 'none'
                }}>
                  {cat.image ? (
                    <img src={cat.image} alt={cat.name} style={{ 
                      width: '100%', height: '100%', objectFit: 'cover',
                      filter: isSelected ? 'brightness(1.15) saturate(1.1)' : 'none',
                      transition: 'filter 0.25s'
                    }} />
                  ) : (
                    <span style={{ fontSize: '24px', filter: isSelected ? 'drop-shadow(0 2px 4px rgba(0,0,0,0.2))' : 'none' }}>{cat.icon || '📦'}</span>
                  )}
                </div>
                <span style={{ 
                  fontSize: '10px', fontWeight: '600', textAlign: 'center',
                  color: isSelected ? themeColor : '#475569',
                  lineHeight: 1.25, maxWidth: '80px',
                  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                  letterSpacing: '0.01em'
                }}>{cat.name}</span>
                {count > 0 && (
                  <span style={{ 
                    fontSize: '10px', fontWeight: '700', marginTop: '3px',
                    color: isSelected ? themeColor : '#94a3b8',
                    backgroundColor: isSelected ? `${themeColor}15` : 'rgba(0,0,0,0.04)',
                    padding: '2px 8px', borderRadius: '10px'
                  }}>{count}</span>
                )}
              </div>
            );
          })}
        </div>
        
        {/* RIGHT CONTENT AREA - Marketplace Experience */}
        <div className="plans-content" style={{ flex: 1, padding: '24px 24px', paddingBottom: '120px', minWidth: 0 }}>
          
          {/* Header Section */}
          <div style={{ marginBottom: '16px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', marginBottom: '12px' }}>
              <div>
                <h1 style={{ fontSize: 'clamp(18px, 5vw, 26px)', fontWeight: '700', color: '#0f172a', margin: 0, letterSpacing: '-0.025em' }}>Marketplace</h1>
                <p style={{ fontSize: '14px', color: '#64748b', margin: '4px 0 0', fontWeight: '500' }}>
                  {selectedCategory === 'ALL' ? `${plans.length} plans available` : `${plans.length} in ${categories.find(c => (c.id || c._id) === selectedCategory)?.name || 'category'}`}
                </p>
                {/* Approved service positioning. Replaces the defensive estimate /
                    guarantee warnings that used to sit here. */}
                <p style={{ fontSize: '13px', color: '#94a3b8', margin: '6px 0 0' }}>
                  Campaigns are tailored to your selected goals, audience and service package.
                </p>
              </div>
              
              {/* Header Controls: Search Toggle + View Toggle */}
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                {/* Search toggle — search field is collapsed by default */}
                <button
                  type="button"
                  aria-label={searchOpen ? 'Close search' : 'Search plans'}
                  aria-expanded={searchOpen}
                  onClick={() => {
                    const opening = !searchOpen;
                    setSearchOpen(opening);
                    if (opening) setTimeout(() => searchInputRef.current?.focus(), 60);
                  }}
                  style={{
                    width: '44px', height: '44px', borderRadius: '12px', flexShrink: 0,
                    border: '1px solid #e2e8f0', cursor: 'pointer',
                    backgroundColor: (searchOpen || searchQuery) ? '#eff6ff' : '#ffffff',
                    boxShadow: '0 2px 12px rgba(0,0,0,0.08)',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    transition: 'all 0.2s'
                  }}
                >
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={(searchOpen || searchQuery) ? '#3b82f6' : '#64748b'} strokeWidth="2">
                    <circle cx="11" cy="11" r="8" />
                    <path d="M21 21l-4.35-4.35" strokeLinecap="round" />
                  </svg>
                </button>

                {/* View Toggle */}
                <div style={{ display: 'flex', gap: '4px', backgroundColor: '#ffffff', borderRadius: '14px', padding: '5px', boxShadow: '0 2px 12px rgba(0,0,0,0.08)', border: '1px solid #e2e8f0' }}>
                {['grid', 'list'].map(mode => (
                  <button
                    key={mode}
                    onClick={() => setViewMode(mode)}
                    style={{
                      padding: '10px 14px', border: 'none', borderRadius: '10px', cursor: 'pointer',
                      backgroundColor: viewMode === mode ? '#0f172a' : 'transparent',
                      transition: 'all 0.2s'
                    }}
                  >
                    {mode === 'grid' ? (
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={viewMode === mode ? '#fff' : '#64748b'} strokeWidth="2">
                        <rect x="3" y="3" width="7" height="7" rx="1" />
                        <rect x="14" y="3" width="7" height="7" rx="1" />
                        <rect x="3" y="14" width="7" height="7" rx="1" />
                        <rect x="14" y="14" width="7" height="7" rx="1" />
                      </svg>
                    ) : (
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={viewMode === mode ? '#fff' : '#64748b'} strokeWidth="2">
                        <path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" strokeLinecap="round" />
                      </svg>
                    )}
                  </button>
                ))}
                </div>
              </div>
            </div>
            
            {/* Search Bar — collapsed by default, revealed via the icon button above */}
            {searchOpen && (
              <div className="search-reveal" style={{ position: 'relative' }}>
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#94a3b8" strokeWidth="2" style={{ position: 'absolute', left: '16px', top: '50%', transform: 'translateY(-50%)' }}>
                  <circle cx="11" cy="11" r="8" />
                  <path d="M21 21l-4.35-4.35" strokeLinecap="round" />
                </svg>
                <input
                  ref={searchInputRef}
                  type="text"
                  placeholder="Search plans..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  style={{
                    width: '100%', padding: '12px 44px 12px 44px', fontSize: '15px',
                    border: '2px solid #e2e8f0', borderRadius: '14px', backgroundColor: '#ffffff',
                    boxShadow: '0 4px 16px rgba(0,0,0,0.04)', outline: 'none',
                    transition: 'all 0.2s', fontWeight: '500', boxSizing: 'border-box'
                  }}
                  onFocus={(e) => { e.target.style.borderColor = '#3b82f6'; e.target.style.boxShadow = '0 4px 20px rgba(59, 130, 246, 0.15)'; }}
                  onBlur={(e) => { e.target.style.borderColor = '#e2e8f0'; e.target.style.boxShadow = '0 4px 16px rgba(0,0,0,0.04)'; }}
                />
                {searchQuery && (
                  <button
                    type="button"
                    aria-label="Clear search"
                    onClick={() => setSearchQuery('')}
                    style={{
                      position: 'absolute', right: '10px', top: '50%', transform: 'translateY(-50%)',
                      width: '28px', height: '28px', borderRadius: '50%', border: 'none',
                      backgroundColor: '#f1f5f9', color: '#64748b', fontSize: '13px', fontWeight: '700',
                      cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center'
                    }}
                  >
                    ✕
                  </button>
                )}
              </div>
            )}
          </div>
        {plans.length === 0 ? (
          <div style={{ backgroundColor: '#fff', borderRadius: '24px', padding: '60px 24px', textAlign: 'center', boxShadow: '0 2px 12px rgba(0,0,0,0.06)' }}>
            <div style={{ fontSize: '64px', marginBottom: '20px' }}>🛒</div>
            <h2 style={{ fontSize: '20px', fontWeight: '700', color: '#1a1a2e', marginBottom: '10px' }}>No plans found</h2>
            <p style={{ fontSize: '15px', color: '#6c757d', marginBottom: '24px' }}>
              {searchQuery ? `No plans match "${searchQuery}"` : selectedCategory !== 'ALL' ? 'No plans in this category.' : 'Check back later for new offers.'}
            </p>
            {(selectedCategory !== 'ALL' || searchQuery) && (
              <button onClick={() => { setSelectedCategory('ALL'); setSearchQuery(''); }} style={{ padding: '14px 28px', backgroundColor: '#28a745', color: '#fff', border: 'none', borderRadius: '14px', fontSize: '15px', fontWeight: '600', cursor: 'pointer' }}>
                View All Plans
              </button>
            )}
          </div>
        ) : (
          /* Responsive Premium Grid - Marketplace Spacing */
          <div className="plans-grid" style={{ 
            display: viewMode === 'grid' ? 'grid' : 'flex', 
            gridTemplateColumns: viewMode === 'grid' ? 'repeat(auto-fill, minmax(260px, 1fr))' : undefined,
            flexDirection: viewMode === 'list' ? 'column' : undefined,
            gap: '24px'
          }}>
            {plans.map((plan, planIndex) => {
              const countdown = formatCountdown(plan.countdownEndDate);
              const mediaArray = Array.isArray(plan.planMedia) ? plan.planMedia : [];
              const currentMediaIdx = activeMediaIndex[plan.id] || 0;
              const coverMedia = mediaArray[currentMediaIdx] || mediaArray[0];
              const isVideo = coverMedia?.type === 'video';
              // Use thumbnail for videos, direct URL for images; fall back to featureImage
              // when a video thumbnail cannot be derived (never renders a broken cover)
              const displayUrl = coverMedia ? (getMediaDisplayUrl(coverMedia) || plan.featureImage || null) : (plan.featureImage || null);
              // Two independent price denominations. The credit price and the UPI rupee
              // price are each shown in their own unit — never converted, struck
              // through or discounted against each other.
              const creditsPrice = plan.offerPrice != null
                ? plan.offerPrice
                : (plan.showCreditsToClient !== false ? (plan.creditCost ?? 0) : null);
              const hasUpiPrice = typeof plan.upiPrice === 'number' && plan.upiPrice >= 1;
              // Monthly EXTERNAL_BILLING Plans are never checked out; the card
              // offers the Plan Support conversation instead of Add. Every other
              // Plan is a normal fixed-price checkout.
              const purchaseMode = plan.purchaseMode === 'EXTERNAL_BILLING'
                ? 'EXTERNAL_BILLING'
                : 'DIRECT';
              const canCheckoutOnline = purchaseMode === 'DIRECT';
              const planKey = plan.id || plan._id;
              // Booking verdict comes from the server unchanged; only the
              // default label is presented as "Slot Full".
              const isFull = plan.booking?.available === false;
              const slotFullLabel = bookingUnavailableLabel(plan.booking?.statusText);
              const authed = isAuthenticated();
              const alertOn = isPlanAlertSubscribed(planKey);
              // A full plan whose state has not been read yet is PENDING, never OFF.
              const alertResolving = authed && isFull && !hasPlanAlertState(planKey) && resolvingAlertIds.has(planKey);
              
              // Premium gradient backgrounds for no-image fallback
              const premiumGradients = [
                'linear-gradient(135deg, #667eea 0%, #764ba2 100%)',
                'linear-gradient(135deg, #f093fb 0%, #f5576c 100%)',
                'linear-gradient(135deg, #4facfe 0%, #00f2fe 100%)',
                'linear-gradient(135deg, #43e97b 0%, #38f9d7 100%)',
                'linear-gradient(135deg, #fa709a 0%, #fee140 100%)',
                'linear-gradient(135deg, #30cfd0 0%, #330867 100%)',
                'linear-gradient(135deg, #5ee7df 0%, #b490ca 100%)',
                'linear-gradient(135deg, #0c3483 0%, #a2b6df 100%)'
              ];
              const fallbackGradient = premiumGradients[planIndex % premiumGradients.length];
              const categoryColor = plan.categoryColor || '#6366f1';
              
              return (
                <div
                  key={plan.id}
                  className={viewMode === 'list' ? 'plan-card plan-card-list' : 'plan-card'}
                  onClick={() => {
                    // Save current position before navigating to detail
                    sessionStorage.setItem('plans_category', selectedCategory);
                    sessionStorage.setItem('plans_scrollY', String(window.scrollY));
                    navigate(`/plans/${plan.id}`, { state: { category: selectedCategory, scrollY: window.scrollY } });
                  }}
                  style={{
                    backgroundColor: '#ffffff', 
                    borderRadius: '20px', 
                    overflow: 'hidden',
                    boxShadow: '0 2px 16px rgba(0,0,0,0.08)',
                    cursor: 'pointer',
                    transition: 'all 0.3s cubic-bezier(0.4, 0, 0.2, 1)',
                    display: 'flex',
                    flexDirection: 'column',
                    border: '1px solid rgba(0,0,0,0.06)'
                  }}
                  onMouseEnter={(e) => { 
                    prefetchPlan(plan.id || plan._id);
                    e.currentTarget.style.transform = 'translateY(-8px)';
                    e.currentTarget.style.boxShadow = '0 24px 48px rgba(0,0,0,0.15)';
                  }}
                  onMouseLeave={(e) => { 
                    e.currentTarget.style.transform = 'translateY(0)';
                    e.currentTarget.style.boxShadow = '0 2px 16px rgba(0,0,0,0.08)';
                  }}
                  onPointerDown={() => prefetchPlan(plan.id || plan._id)}
                >  
                  {/* Media — every plan image/video thumbnail/GIF uses the same square
                      frame in grid and list mode, so card heights stay consistent. */}
                  <MediaFrame
                    ratio="1 / 1"
                    className={viewMode === 'list' ? 'plan-media-list' : undefined}
                    style={{
                      width: '100%',
                      borderRadius: 'inherit',
                      background: displayUrl ? PLAN_MEDIA_BACKGROUND : fallbackGradient,
                      flexShrink: 0
                    }}>
                    {displayUrl ? (
                      <>
                        <img 
                          src={displayUrl} 
                          alt={plan.title} 
                          style={{ ...planMediaFit, objectFit: 'cover' }}
                          loading="lazy"
                          onError={(e) => { e.target.style.display = 'none'; e.target.nextSibling && (e.target.nextSibling.style.display = 'flex'); }}
                        />
                        {/* Fallback if image fails */}
                        <div style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', display: 'none', alignItems: 'center', justifyContent: 'center', background: fallbackGradient }}>
                          <span style={{ fontSize: '48px', opacity: 0.8 }}>{isVideo ? '🎬' : '📦'}</span>
                        </div>
                        {/* Subtle overlay gradient */}
                        <div style={{ position: 'absolute', bottom: 0, left: 0, right: 0, height: '50%', background: 'linear-gradient(to top, rgba(0,0,0,0.25) 0%, transparent 100%)' }} />
                        {/* Play icon overlay for videos */}
                        {isVideo && (
                          <div style={{ position: 'absolute', top: '12px', right: '12px', width: '32px', height: '32px', borderRadius: '50%', backgroundColor: 'rgba(0,0,0,0.6)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="#fff">
                              <polygon points="5,3 19,12 5,21" />
                            </svg>
                          </div>
                        )}
                      </>
                    ) : (
                      /* PREMIUM FALLBACK - No grey empty boxes */
                      <div style={{
                        width: '100%', height: '100%', display: 'flex', flexDirection: 'column',
                        alignItems: 'center', justifyContent: 'center', textAlign: 'center',
                        boxSizing: 'border-box',
                        padding: viewMode === 'list' ? '18px 24px' : 'clamp(14px, 6%, 20px)',
                        position: 'relative', overflow: 'hidden'
                      }}>
                        {/* Noise texture overlay */}
                        <div style={{ position: 'absolute', inset: 0, opacity: 0.08, backgroundImage: 'url("data:image/svg+xml,%3Csvg viewBox=%270 0 200 200%27 xmlns=%27http://www.w3.org/2000/svg%27%3E%3Cfilter id=%27noise%27%3E%3CfeTurbulence type=%27fractalNoise%27 baseFrequency=%270.8%27 stitchTiles=%27stitch%27/%3E%3C/filter%3E%3Crect width=%27100%25%27 height=%27100%25%27 filter=%27url(%23noise)%27/%3E%3C/svg%3E")', backgroundSize: 'cover' }} />
                        
                        {/* Category icon watermark — decorative only, kept behind the copy */}
                        <div aria-hidden="true" style={{ position: 'absolute', bottom: '-18px', right: '-18px', fontSize: '104px', lineHeight: 1, opacity: 0.08, transform: 'rotate(-15deg)', pointerEvents: 'none' }}>
                          {plan.categoryIcon || '📦'}
                        </div>

                        {/* Centred title block: balanced padding and line height so
                            long names wrap cleanly on the narrowest phone cards. */}
                        <div style={{
                          position: 'relative', zIndex: 2, display: 'flex', flexDirection: 'column',
                          alignItems: 'center', gap: '8px', width: '100%', maxWidth: '100%', minWidth: 0
                        }}>
                          <h4 style={{
                            fontSize: viewMode === 'list' ? '13.5px' : 'clamp(12.5px, 3.6vw, 14px)',
                            fontWeight: '700', color: '#ffffff', margin: 0,
                            textAlign: 'center', lineHeight: 1.35, letterSpacing: '0.01em',
                            textShadow: '0 2px 8px rgba(0,0,0,0.35)',
                            textWrap: 'balance', overflowWrap: 'anywhere', wordBreak: 'break-word',
                            display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical',
                            overflow: 'hidden', width: '100%'
                          }}>
                            {plan.title}
                          </h4>

                          {creditsPrice != null && creditsPrice > 0 && (
                            <div style={{
                              maxWidth: '100%', padding: '5px 12px',
                              backgroundColor: 'rgba(255,255,255,0.2)',
                              border: '1px solid rgba(255,255,255,0.25)',
                              borderRadius: '999px', backdropFilter: 'blur(8px)',
                              overflow: 'hidden'
                            }}>
                              <span style={{
                                display: 'block', fontSize: 'clamp(11.5px, 3.2vw, 13px)',
                                fontWeight: '800', color: '#ffffff', whiteSpace: 'nowrap',
                                overflow: 'hidden', textOverflow: 'ellipsis'
                              }}>
                                {plan.offerPrice ?? plan.creditCost} credits
                              </span>
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                    
                    {/* Media Dots */}
                    {mediaArray.length > 1 && viewMode === 'grid' && (
                      <div style={{ 
                        position: 'absolute', bottom: '8px', left: '50%', 
                        transform: 'translateX(-50%)', display: 'flex', gap: '2px'
                      }}>
                        {mediaArray.map((_, idx) => (
                          <button
                            key={idx}
                            onClick={(e) => { 
                              e.stopPropagation(); 
                              setActiveMediaIndex(prev => ({ ...prev, [plan.id]: idx })); 
                            }}
                            style={{
                              width: '24px', height: '24px', border: 'none', cursor: 'pointer',
                              background: 'transparent', padding: 0,
                              display: 'flex', alignItems: 'center', justifyContent: 'center',
                              WebkitTapHighlightColor: 'transparent',
                            }}
                          >
                            <span style={{
                              display: 'block', width: '8px', height: '8px', borderRadius: '50%',
                              backgroundColor: idx === currentMediaIdx ? '#fff' : 'rgba(255,255,255,0.5)',
                              boxShadow: '0 2px 6px rgba(0,0,0,0.3)',
                              transition: 'all 0.2s',
                            }} />
                          </button>
                        ))}
                      </div>
                    )}
                  </MediaFrame>

                  {/* Content Section - Compact Typography */}
                  <div style={{ padding: viewMode === 'list' ? '14px 16px' : '12px 14px 14px', flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
                    {/* Row 1 — category on the left, countdown on the right. */}
                    {(plan.categoryName || countdown) && (
                      <div style={{
                        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                        gap: '8px', marginBottom: '6px'
                      }} className="plan-meta">
                        <div style={{ display: 'flex', alignItems: 'center', minWidth: 0 }}>
                          {plan.categoryName && (
                            <span className="plan-cat" style={{
                              display: 'inline-flex', alignItems: 'center', gap: '4px',
                              padding: '2px 8px', borderRadius: '999px',
                              backgroundColor: '#f1f5f9', border: '1px solid #e2e8f0',
                              color: categoryColor, fontSize: '10px', fontWeight: '700',
                              letterSpacing: '0.02em', lineHeight: 1.6, maxWidth: '100%', minWidth: 0
                            }}>
                              {plan.categoryIcon && <span style={{ fontSize: '11px', flexShrink: 0 }}>{plan.categoryIcon}</span>}
                              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                {plan.categoryName}
                              </span>
                            </span>
                          )}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
                          {countdown && (
                            <span className="plan-countdown" style={{
                              display: 'inline-flex', alignItems: 'center', gap: '4px',
                              padding: '2px 8px', borderRadius: '999px',
                              backgroundColor: '#fff7ed', border: '1px solid #fed7aa',
                              color: '#c2410c', fontSize: '10px', fontWeight: '700',
                              letterSpacing: '0.02em', lineHeight: 1.6
                            }}>
                              <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                <path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10 10-4.5 10-10S17.5 2 12 2zm0 18c-4.4 0-8-3.6-8-8s3.6-8 8-8 8 3.6 8 8-3.6 8-8 8zm.5-13H11v6l5.2 3.2.8-1.3-4.5-2.7V7z"/>
                              </svg>
                              {countdown}
                            </span>
                          )}
                        </div>
                      </div>
                    )}
                    <h3 style={{ 
                      fontSize: viewMode === 'list' ? '16px' : '15px', 
                      fontWeight: '600', 
                      color: '#0f172a', 
                      margin: '0 0 7px',
                      lineHeight: 1.3,
                      display: '-webkit-box',
                      WebkitLineClamp: 2,
                      WebkitBoxOrient: 'vertical',
                      overflow: 'hidden',
                      letterSpacing: '-0.01em'
                    }}>
                      {plan.title}
                    </h3>

                    {plan.description && viewMode === 'list' && (
                      <div 
                        className="plan-desc"
                        style={{ 
                          fontSize: '13px', color: '#64748b', margin: '0 0 10px',
                          lineHeight: 1.55,
                          maxHeight: '3.2em', overflow: 'hidden'
                        }}
                        dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(plan.description) }}
                      />
                    )}

                    {(plan.estimatedResults || plan.campaignDurationDays || plan.allInclusive === true) && (
                      <p style={{ fontSize: 12, color: '#64748b', margin: '4px 0' }}>
                        {plan.campaignDurationDays ? `${plan.campaignDurationDays}-day campaign. ` : ''}
                        {plan.estimatedResults ? `Estimated ${plan.estimatedResults}. ` : ''}
                        {plan.allInclusive === true ? 'All-inclusive for the stated scope.' : ''}
                      </p>
                    )}
                    {/* Two independent payment options, each shown in its own unit.
                        No strike-through, discount percentage or savings comparison. */}
                    {!canCheckoutOnline && (
                      <div style={{ fontSize: 11.5, fontWeight: 700, color: '#6d28d9', marginBottom: '8px' }}>
                        Monthly — billed outside the app
                      </div>
                    )}
                    {(canCheckoutOnline && (creditsPrice != null || hasUpiPrice)) && (
                      <div className="plan-prices" style={{ display: 'flex', flexDirection: 'column', gap: '2px', marginBottom: '8px' }}>
                        {creditsPrice != null && (
                          <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '8px' }}>
                            <span style={{ fontSize: '11.5px', fontWeight: '600', color: '#64748b' }}>Credits Payment</span>
                            <span className="plan-price-final" style={{ fontSize: '16px', fontWeight: '800', color: '#0f172a', letterSpacing: '-0.02em', lineHeight: 1.2, whiteSpace: 'nowrap' }}>
                              {creditsPrice.toLocaleString('en-IN')} credits
                            </span>
                          </div>
                        )}
                        {hasUpiPrice && (
                          <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '8px' }}>
                            <span style={{ fontSize: '11.5px', fontWeight: '600', color: '#64748b' }}>UPI Payment</span>
                            <span style={{ fontSize: '15px', fontWeight: '800', color: '#0f172a', lineHeight: 1.2, whiteSpace: 'nowrap' }}>
                              ₹{plan.upiPrice.toLocaleString('en-IN', { maximumFractionDigits: 2 })}
                            </span>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Row 4 — Details on the right. */}
                    <div className="plan-save-row" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginBottom: '10px' }}>
                      <div style={{ flex: 1, minWidth: 0 }} />
                      <button
                        className="plan-details-btn"
                        onClick={(e) => { e.stopPropagation(); sessionStorage.setItem('plans_category', selectedCategory); sessionStorage.setItem('plans_scrollY', String(window.scrollY)); navigate(`/plans/${plan.id}`, { state: { category: selectedCategory, scrollY: window.scrollY } }); }}
                        style={{
                          flexShrink: 0, padding: '5px 14px', backgroundColor: '#f1f5f9', color: '#475569',
                          fontSize: '11.5px', fontWeight: '600', borderRadius: '10px', border: '1px solid #e2e8f0',
                          cursor: 'pointer', transition: 'all 0.2s', whiteSpace: 'nowrap'
                        }}
                      >
                        Details
                      </button>
                    </div>

                    {/* Row 5 — Chat and Add share one row (the quantity stepper
                        replaces Add once the plan is in the cart). */}
                    <div className="plan-actions">
                      
                      {/* Plan Support Chat — primary inquiry channel (authenticated clients) */}
                      <button
                        onClick={(e) => { e.stopPropagation(); handleOpenChat(plan); }}
                        className="plan-chat-btn"
                        title="Chat with us about this plan"
                        style={{
                          width: '100%', padding: '10px 8px', backgroundColor: '#667eea', color: '#fff',
                          fontSize: '12px', fontWeight: '600', borderRadius: '10px', border: 'none',
                          cursor: 'pointer', transition: 'all 0.2s', whiteSpace: 'nowrap',
                          display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px'
                        }}
                      >
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                          <path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2z" />
                        </svg>
                        Chat
                      </button>

                      {/* WhatsApp plan inquiry — hidden by default; shown only when an admin enabled it */}
                      {whatsappEnabled && inquiryNumber && (() => {
                        const waLink = buildPlanInquiryLink(inquiryNumber, plan);
                        if (!waLink) return null;
                        return (
                          <button
                            onClick={(e) => { e.stopPropagation(); window.open(waLink, '_blank', 'noopener,noreferrer'); }}
                            className="wa-inquiry-btn"
                            title="Inquire on WhatsApp"
                            style={{
                              width: '100%', padding: '10px 8px', backgroundColor: '#fff', color: '#128C7E',
                              fontSize: '12px', fontWeight: '600', borderRadius: '10px', border: '1px solid #d1fae5',
                              cursor: 'pointer', transition: 'all 0.2s', whiteSpace: 'nowrap',
                              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px'
                            }}
                          >
                            <svg width="15" height="15" viewBox="0 0 24 24" fill="#25d366" aria-hidden="true">
                              <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z"/>
                            </svg>
                            WhatsApp
                          </button>
                        );
                      })()}

                      {/* Booking unavailable (daily capacity reached or Admin
                          closed it). The verdict is unchanged; only the default
                          label reads "Slot Full". Capacity, order count and
                          remaining slots are never rendered. */}
                      {isFull ? (
                        <div
                          className="plan-slot-full"
                          role="status"
                          aria-live="polite"
                          title={slotFullLabel}
                        >
                          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true" style={{ flexShrink: 0 }}>
                            <circle cx="12" cy="12" r="9" />
                            <path d="M12 7v5l3 2" strokeLinecap="round" strokeLinejoin="round" />
                          </svg>
                          <span className="plan-slot-full-text">{slotFullLabel}</span>
                        </div>
                      ) : canCheckoutOnline && isInCart(plan.id || plan._id) && getCartItemQuantity(plan.id || plan._id) > 0 ? (
                        <div className="plan-qty">
                          <button
                            onClick={(e) => { e.stopPropagation(); handleQuantityChange(plan.id || plan._id, getCartItemQuantity(plan.id || plan._id) - 1); }}
                            style={{
                              width: '32px', height: '32px',
                              backgroundColor: '#f1f5f9', color: '#475569',
                              fontSize: '16px', fontWeight: '600', borderRadius: '8px', border: '1px solid #e2e8f0',
                              cursor: 'pointer', transition: 'all 0.2s', display: 'flex',
                              alignItems: 'center', justifyContent: 'center'
                            }}
                          >
                            −
                          </button>
                          <span style={{ fontSize: '14px', fontWeight: '600', minWidth: '20px', textAlign: 'center' }}>
                            {getCartItemQuantity(plan.id || plan._id)}
                          </span>
                          <button
                            onClick={(e) => { e.stopPropagation(); handleQuantityChange(plan.id || plan._id, getCartItemQuantity(plan.id || plan._id) + 1); }}
                            style={{
                              width: '32px', height: '32px',
                              backgroundColor: '#f1f5f9', color: '#475569',
                              fontSize: '16px', fontWeight: '600', borderRadius: '8px', border: '1px solid #e2e8f0',
                              cursor: 'pointer', transition: 'all 0.2s', display: 'flex',
                              alignItems: 'center', justifyContent: 'center'
                            }}
                          >
                            +
                          </button>
                        </div>
                      ) : !canCheckoutOnline ? (
                        <button
                          onClick={(e) => { e.stopPropagation(); handleOpenChat(plan); }}
                          className="plan-quote-btn"
                          title="Contact us about monthly billing"
                          style={{
                            width: '100%', padding: '10px 8px',
                            background: 'linear-gradient(135deg, #0f766e 0%, #115e59 100%)',
                            color: '#fff',
                            fontSize: '12px', fontWeight: '600', borderRadius: '10px', border: 'none',
                            cursor: 'pointer',
                            display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '4px',
                            boxShadow: '0 4px 12px rgba(15, 118, 110, 0.3)',
                            transition: 'all 0.2s', whiteSpace: 'nowrap'
                          }}
                        >
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                            <path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2z" />
                          </svg>
                          Contact Us
                        </button>
                      ) : (
                        <button
                          onClick={(e) => handleAddToCart(plan, e)}
                          className="plan-add-btn"
                          style={{
                            width: '100%', padding: '10px 8px', 
                            background: 'linear-gradient(135deg, #7c3aed 0%, #6d28d9 100%)', 
                            color: '#fff',
                            fontSize: '12px', fontWeight: '600', borderRadius: '10px', border: 'none',
                            cursor: 'pointer',
                            display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '4px',
                            boxShadow: '0 4px 12px rgba(124, 58, 237, 0.3)',
                            transition: 'all 0.2s', whiteSpace: 'nowrap'
                          }}
                        >
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                            <path d="M12 5v14M5 12h14" strokeLinecap="round" strokeLinejoin="round" />
                          </svg>
                          Add
                        </button>
                      )}

                      {/* Notify Me — the EXISTING Plan Availability Subscription.
                          Shown while this plan is full, and when this client
                          already has an alert saved so it can be undone right
                          here instead of opening the Plan Detail. */}
                      {(isFull || alertOn) && (
                        <div className="plan-notify-row" onClick={(e) => e.stopPropagation()}>
                          <div className="plan-notify-copy">
                            <span className="plan-notify-title">Notify Me</span>
                            <span className="plan-notify-sub">
                              {!authed
                                ? 'Sign in to get alerted'
                                : alertResolving
                                  ? 'Checking alert status…'
                                  : (alertOn ? 'One alert when a slot opens' : 'Get one alert when it opens')}
                            </span>
                          </div>
                          {authed ? (
                            <button
                              type="button"
                              role="switch"
                              aria-checked={alertOn}
                              aria-busy={alertResolving || undefined}
                              aria-label={alertOn ? `Turn off the availability alert for ${plan.title}` : `Notify me when ${plan.title} is available`}
                              disabled={alertResolving || alertBusyId === planKey}
                              onClick={(e) => handleTogglePlanAlert(plan, e)}
                              className={`plan-notify-switch${alertOn ? ' is-on' : ''}${alertResolving ? ' is-resolving' : ''}`}
                            >
                              <span className="plan-notify-knob">
                                {(alertResolving || alertBusyId === planKey) && <span className="plan-notify-spin" aria-hidden="true" />}
                              </span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="plan-notify-cta"
                              onClick={(e) => handleTogglePlanAlert(plan, e)}
                            >
                              Sign In
                            </button>
                          )}
                        </div>
                      )}

                      {/* View Cart Button - Visible when cart has items */}
                      {cartCount > 0 && (
                        <button
                          onClick={(e) => { e.stopPropagation(); navigate('/cart'); }}
                          className="plan-viewcart"
                          style={{
                            width: '100%', padding: '10px 8px', 
                            background: 'linear-gradient(135deg, #6366f1 0%, #4f46e5 100%)', 
                            color: '#fff',
                            fontSize: '12px', fontWeight: '600', borderRadius: '10px', border: 'none',
                            cursor: 'pointer',
                            display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '4px',
                            boxShadow: '0 4px 12px rgba(99, 102, 241, 0.3)',
                            transition: 'all 0.2s', whiteSpace: 'nowrap'
                          }}
                        >
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                            <circle cx="9" cy="21" r="1" />
                            <circle cx="20" cy="21" r="1" />
                            <path d="M1 1h4l2.68 13.39a2 2 0 002 1.61h9.72a2 2 0 002-1.61L23 6H6" strokeLinecap="round" strokeLinejoin="round" />
                          </svg>
                          View Cart ({cartCount})
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        </div>
      </div>

      <style>{`
        @keyframes shimmer { 0% { opacity: 1; } 50% { opacity: 0.5; } 100% { opacity: 1; } }
        @keyframes slideDown { from { opacity: 0; transform: translate(-50%, -20px); } to { opacity: 1; transform: translate(-50%, 0); } }
        @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
        @keyframes searchReveal { from { opacity: 0; transform: translateY(-6px); } to { opacity: 1; transform: translateY(0); } }
        .search-reveal { animation: searchReveal 0.18s ease-out; }
        .wa-inquiry-btn:hover { background-color: #f0fdf4 !important; border-color: #25d366 !important; }
        .wa-inquiry-btn:active { transform: scale(0.98); }

        /* Plan card action row — Chat and Add share one line, extras stack below */
        .plan-actions {
          display: grid;
          grid-template-columns: 1fr 1fr;
          gap: 8px;
          align-items: stretch;
          margin-top: auto;
        }
        .plan-actions > .plan-chat-btn { grid-column: 1; grid-row: 1; }
        .plan-actions > .plan-add-btn { grid-column: 2; grid-row: 1; }
        .plan-actions > .plan-slot-full { grid-column: 2; grid-row: 1; }
        .plan-actions > .plan-notify-row { grid-column: 1 / -1; grid-row: 2; }
        .plan-actions > .wa-inquiry-btn,
        .plan-actions > .plan-viewcart { grid-column: 1 / -1; }
        .plan-actions > button { height: 36px; }

        /* Booking-unavailable status — compact warning chip instead of a large
           static grey button, so it balances Chat on the same row. */
        .plan-slot-full {
          box-sizing: border-box;
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 5px;
          height: 36px;
          min-width: 0;
          padding: 0 8px;
          border-radius: 10px;
          background-color: #fff7ed;
          border: 1px solid #fed7aa;
          color: #b45309;
          font-size: 12px;
          font-weight: 700;
          line-height: 1.15;
          text-align: center;
        }
        .plan-slot-full-text {
          min-width: 0;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }

        /* Notify Me row — the existing availability subscription, one per card */
        .plan-notify-row {
          box-sizing: border-box;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          min-height: 36px;
          padding: 4px 8px;
          border-radius: 10px;
          background-color: #f8fafc;
          border: 1px solid #eef2f6;
        }
        .plan-notify-copy {
          display: flex;
          flex-direction: column;
          gap: 1px;
          min-width: 0;
        }
        .plan-notify-title {
          font-size: 11.5px;
          font-weight: 700;
          color: #334155;
          line-height: 1.3;
        }
        .plan-notify-sub {
          font-size: 10px;
          font-weight: 500;
          color: #94a3b8;
          line-height: 1.3;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .plan-notify-switch {
          flex-shrink: 0;
          box-sizing: border-box;
          width: 40px;
          height: 24px;
          padding: 3px;
          border: none;
          border-radius: 999px;
          background: #cbd5e1;
          cursor: pointer;
          display: flex;
          align-items: center;
          transition: background 0.2s;
          -webkit-tap-highlight-color: transparent;
        }
        .plan-notify-switch.is-on { background: #16a34a; }
        .plan-notify-switch:disabled { cursor: progress; opacity: 0.75; }
        /* Unknown state (still being read): neutral, spinner in the knob — it
           must never look like an OFF switch the client can trust. */
        .plan-notify-switch.is-resolving { background: #e2e8f0; }
        .plan-notify-knob {
          width: 18px;
          height: 18px;
          border-radius: 50%;
          background: #fff;
          box-shadow: 0 1px 3px rgba(15,23,42,0.25);
          display: flex;
          align-items: center;
          justify-content: center;
          transition: transform 0.2s;
        }
        .plan-notify-switch.is-on .plan-notify-knob { transform: translateX(16px); }
        .plan-notify-spin {
          width: 9px;
          height: 9px;
          border-radius: 50%;
          border: 2px solid #94a3b8;
          border-top-color: transparent;
          animation: spin 0.7s linear infinite;
        }
        .plan-notify-cta {
          flex-shrink: 0;
          height: 26px;
          padding: 0 10px;
          border: 1px solid #ddd6fe;
          border-radius: 8px;
          background: #f5f3ff;
          color: #6d28d9;
          font-size: 10.5px;
          font-weight: 700;
          cursor: pointer;
          white-space: nowrap;
        }
        .plan-notify-cta:active { transform: scale(0.97); }
        .plan-actions > .plan-qty {
          grid-column: 2;
          grid-row: 1;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 4px;
          height: 36px;
          padding: 0 6px;
          background-color: #f1f5f9;
          border: 1px solid #e2e8f0;
          border-radius: 10px;
        }
        
        /* Hide scrollbar on sidebar - Premium feel */
        .category-rail::-webkit-scrollbar {
          display: none;
        }
        
        /* Rich text description styling in list cards */
        .plans-grid .plan-desc p {
          margin: 0 !important;
          display: block;
        }
        .plans-grid .plan-desc p > br {
          display: none;
        }
        .plans-grid .plan-desc h1,
        .plans-grid .plan-desc h2,
        .plans-grid .plan-desc h3,
        .plans-grid .plan-desc h4,
        .plans-grid .plan-desc h5,
        .plans-grid .plan-desc h6 {
          font-size: 13px !important;
          margin: 0 !important;
          font-weight: 500 !important;
          display: inline;
        }
        .plans-grid .plan-desc ul,
        .plans-grid .plan-desc ol {
          margin: 0 !important;
          padding-left: 16px !important;
        }
        .plans-grid .plan-desc li {
          margin: 0 !important;
        }
        
        /* MOBILE RESPONSIVE - Swiggy Marketplace Pattern */
        @media (max-width: 768px) {
          /* Vertical stack on mobile */
          .plans-layout {
            flex-direction: column !important;
          }
          
          /* Sidebar horizontal scroll — compact premium rail */
          .category-rail {
            position: relative !important;
            top: 0 !important;
            width: 100% !important;
            min-width: 100% !important;
            max-width: 100% !important;
            height: auto !important;
            max-height: none !important;
            border-right: none !important;
            border-bottom: 1px solid #eef2f6 !important;
            padding: 8px 10px !important;
            display: flex !important;
            flex-direction: row !important;
            gap: 6px !important;
            box-sizing: border-box !important;
            overflow-x: auto !important;
            overflow-y: hidden !important;
            -webkit-overflow-scrolling: touch !important;
            box-shadow: 0 2px 12px rgba(0,0,0,0.06) !important;
          }
          
          /* Category items compact on mobile — closer together, still readable */
          .category-rail > div {
            flex-shrink: 0 !important;
            margin: 0 !important;
            padding: 6px 5px !important;
            min-width: 54px !important;
            border-radius: 12px !important;
          }
          
          /* Smaller category icons keep items tight without losing hierarchy */
          .category-rail .cat-icon {
            width: 40px !important;
            height: 40px !important;
            border-radius: 11px !important;
            margin-bottom: 4px !important;
          }
          
          /* Trim the count pill so it does not widen the chip */
          .category-rail > div > span + span {
            font-size: 10px !important;
            padding: 1px 6px !important;
            margin-top: 2px !important;
          }
          
          /* Content area mobile spacing — slimmer sides so two cards fit per row */
          .plans-content {
            padding: 12px 10px 140px !important;
          }
          
          /* Exactly two cards per row on mobile */
          .plans-grid {
            grid-template-columns: repeat(2, 1fr) !important;
            gap: 8px !important;
          }
          
          /* Mobile Card Adjustments */
          .plans-grid > div {
            border-radius: 14px !important;
          }
          
          /* List mode on mobile keeps its roomy stacked presentation */
          .plans-grid .plan-card-list {
            flex-direction: column !important;
          }
          
          .plans-grid .plan-media-list {
            width: 100% !important;
          }
          
          .plans-grid .plan-card-list > div:last-child {
            padding: 12px 14px 14px !important;
          }
          
          /* Compact metrics for the two-column grid cards only */
          .plans-grid .plan-card:not(.plan-card-list) > div:last-child {
            padding: 9px 9px 10px !important;
          }
          
          .plans-grid .plan-card:not(.plan-card-list) .plan-meta {
            gap: 4px !important;
            margin-bottom: 4px !important;
          }
          
          .plans-grid .plan-card:not(.plan-card-list) .plan-meta .plan-cat,
          .plans-grid .plan-card:not(.plan-card-list) .plan-meta .plan-countdown,
          .plans-grid .plan-card:not(.plan-card-list) .plan-meta .plan-offer {
            font-size: clamp(9px, 2.4vw, 10px) !important;
            padding: 1px 6px !important;
            line-height: 1.6 !important;
            gap: 3px !important;
          }
          
          .plans-grid .plan-card:not(.plan-card-list) .plan-meta .plan-cat > span:first-child {
            font-size: 10px !important;
          }
          
          .plans-grid .plan-card:not(.plan-card-list) h3 {
            font-size: clamp(12px, 3.4vw, 14px) !important;
            line-height: 1.25 !important;
            margin: 0 0 5px !important;
          }
          
          /* Price row stays on one line — 5-digit credit values included */
          .plans-grid .plan-card:not(.plan-card-list) .plan-prices {
            gap: 4px !important;
            margin-bottom: 6px !important;
            flex-wrap: nowrap !important;
          }
          
          .plans-grid .plan-card:not(.plan-card-list) .plan-price-old {
            font-size: clamp(9px, 2.4vw, 10px) !important;
          }
          
          .plans-grid .plan-card:not(.plan-card-list) .plan-price-final {
            font-size: clamp(11.5px, 3.1vw, 13px) !important;
            letter-spacing: -0.01em !important;
          }
          
          .plans-grid .plan-card:not(.plan-card-list) .plan-save-row {
            gap: 4px !important;
            margin-bottom: 7px !important;
          }
          
          .plans-grid .plan-card:not(.plan-card-list) .plan-save {
            font-size: clamp(9.5px, 2.5vw, 10.5px) !important;
          }
          
          .plans-grid .plan-card:not(.plan-card-list) .plan-details-btn {
            padding: 3px 7px !important;
            font-size: clamp(9px, 2.4vw, 10px) !important;
            border-radius: 8px !important;
          }
          
          .plans-grid .plan-card:not(.plan-card-list) .plan-actions {
            gap: 6px !important;
          }
          
          .plans-grid .plan-card:not(.plan-card-list) .plan-actions > button {
            height: 30px !important;
            padding: 0 4px !important;
            font-size: clamp(10px, 2.6vw, 11px) !important;
            border-radius: 8px !important;
            gap: 4px !important;
          }

          /* Keep the two-column cards compact: same row heights as the
             Chat/Add row, no stacked sub-copy. */
          .plans-grid .plan-card:not(.plan-card-list) .plan-slot-full {
            height: 30px !important;
            padding: 0 5px !important;
            gap: 3px !important;
            border-radius: 8px !important;
            font-size: clamp(9.5px, 2.5vw, 10.5px) !important;
          }
          .plans-grid .plan-card:not(.plan-card-list) .plan-notify-row {
            min-height: 30px !important;
            padding: 2px 6px !important;
            gap: 6px !important;
            border-radius: 8px !important;
          }
          .plans-grid .plan-card:not(.plan-card-list) .plan-notify-title {
            font-size: 10px !important;
            line-height: 1.2 !important;
          }
          .plans-grid .plan-card:not(.plan-card-list) .plan-notify-sub {
            display: none !important;
          }
          .plans-grid .plan-card:not(.plan-card-list) .plan-notify-switch {
            width: 34px !important;
            height: 20px !important;
            padding: 2px !important;
          }
          .plans-grid .plan-card:not(.plan-card-list) .plan-notify-knob {
            width: 16px !important;
            height: 16px !important;
          }
          .plans-grid .plan-card:not(.plan-card-list) .plan-notify-switch.is-on .plan-notify-knob {
            transform: translateX(14px) !important;
          }
          .plans-grid .plan-card:not(.plan-card-list) .plan-notify-cta {
            height: 22px !important;
            padding: 0 8px !important;
            font-size: 10px !important;
            border-radius: 7px !important;
          }
          
          .plans-grid .plan-card:not(.plan-card-list) .plan-actions svg {
            width: 12px !important;
            height: 12px !important;
          }
          
          .plans-grid .plan-card:not(.plan-card-list) .plan-actions > .plan-qty {
            height: 30px !important;
            padding: 0 4px !important;
            border-radius: 8px !important;
          }
          
          .plans-grid .plan-card:not(.plan-card-list) .plan-qty button {
            width: 22px !important;
            height: 22px !important;
            padding: 0 !important;
            font-size: 13px !important;
            border-radius: 6px !important;
          }
          
          .plans-grid .plan-card:not(.plan-card-list) .plan-qty span {
            font-size: 11px !important;
            min-width: 14px !important;
          }
        }
        
        /* Smallest phones: drop the status icon and tighten the gap so
           "Slot Full" never truncates inside a half-width action cell. */
        @media (max-width: 360px) {
          .plans-grid .plan-card:not(.plan-card-list) .plan-slot-full > svg { display: none !important; }
          .plans-grid .plan-card:not(.plan-card-list) .plan-actions { gap: 4px !important; }
        }

        /* Tablet - Premium spacing maintained */
        @media (min-width: 769px) and (max-width: 1024px) {
          .category-rail {
            width: 90px !important;
            min-width: 90px !important;
            max-width: 90px !important;
          }
          
          .plans-grid {
            grid-template-columns: repeat(2, 1fr) !important;
            gap: 20px !important;
          }
        }

        /* Wide list cards - keep the offer badge beside the category, not at the far edge */
        @media (min-width: 769px) {
          .plans-grid .plan-card-list .plan-meta {
            justify-content: flex-start !important;
            gap: 10px !important;
          }
          
          /* Two-line title slot keeps price/action rows aligned across grid columns */
          .plans-grid .plan-card:not(.plan-card-list) h3 {
            min-height: 2.6em;
          }
        }
      `}</style>

      <PlanChatModal
        plan={chatPlan}
        open={Boolean(chatPlan)}
        onClose={() => setChatPlan(null)}
        openNonce={chatPlan?.openNonce || 0}
      />
    </div>
  );
};

export default Plans;
