import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import Header from '../components/Header';
import PlanTerms from '../components/PlanTerms';
import api from '../services/api';
import DOMPurify from 'dompurify';
import { useCart } from '../context/CartContext';
import { isAuthenticated } from '../services/authService';
import { readCache, readCacheEntry, cachedFetch, invalidate } from '../services/smartCache';
import { planDetailCacheKey, PLAN_DETAIL_FRESH_MS } from '../services/planCache';
import { usePlanAlerts, hydratePlanAlert, setPlanAlertSubscribed } from '../services/planAlerts';
import { bookingUnavailableLabel } from '../utils/bookingLabel';
import { buildPlanInquiryLink } from '../utils/whatsappInquiry';
import PlanChatModal from '../components/PlanChatModal';
import MediaFrame, { planMediaFit } from '../components/MediaFrame';

// Fixed process copy for the plan workflow. These are generic steps, not
// delivery commitments; all delivery/revision values come from admin data.
const HOW_IT_WORKS_STEPS = [
  {
    title: 'Book Your Plan',
    description: 'Choose the plan that fits your goals and add it to your cart.',
    icon: (
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <circle cx="9" cy="21" r="1" />
        <circle cx="20" cy="21" r="1" />
        <path d="M1 1h4l2.68 13.39a2 2 0 002 1.61h9.72a2 2 0 002-1.61L23 6H6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    ),
  },
  {
    title: 'Submit Requirements & Content',
    description: 'Share your brief, brand details and content after booking.',
    icon: (
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <path d="M12 16V4m0 0L8 8m4-4l4 4M4 16v2a2 2 0 002 2h12a2 2 0 002-2v-2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    ),
  },
  {
    title: 'Task Assignment',
    description: 'Our team is assigned and your task workflow is set up.',
    icon: (
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2M9 7a4 4 0 100 8 4 4 0 000-8" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M23 21v-2a4 4 0 00-3-3.87M16 3.13a4 4 0 010 7.75" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    ),
  },
  {
    title: 'Work & Final Delivery',
    description: 'Track progress and receive the final delivery in your workspace.',
    icon: (
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <path d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    ),
  },
];

const PlanDetail = () => {
  const { planId } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { addToCart, isInCart } = useCart();
  const [plan, setPlan] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [toast, setToast] = useState(null);
  const [currentMediaIdx, setCurrentMediaIdx] = useState(0);
  // Independent index for the Outcome / Work Samples carousel (same media).
  const [sampleIdx, setSampleIdx] = useState(0);
  const [addedToCart, setAddedToCart] = useState(false);
  // URL of a video that failed to load/play — falls back to the image (no retries)
  const [failedVideoUrl, setFailedVideoUrl] = useState(null);
  const primaryVideoRef = useRef(null);
  // Admin-configured WhatsApp number for the plan inquiry button. Fetched fresh on
  // mount so an admin change is reflected on the next visit; the button stays hidden
  // if the number cannot be loaded (never a dead link).
  const [inquiryNumber, setInquiryNumber] = useState('');
  // WhatsApp plan inquiry is hidden unless an admin explicitly enabled it.
  const [whatsappEnabled, setWhatsappEnabled] = useState(false);
  // Plan Support Chat modal (authenticated clients only).
  const [chatOpen, setChatOpen] = useState(false);
  // Client-controlled availability alert for THIS plan. The value lives in one
  // shared, client-scoped store, so a choice made on the Plan Listing card is
  // already visible here and vice versa. The server remains the source of
  // truth: it returns subscribed:true only while this client's own
  // subscription for this exact plan is active.
  const { isSubscribed: isPlanAlertSubscribed } = usePlanAlerts();
  const alertSubscribed = isPlanAlertSubscribed(planId);
  const [alertBusy, setAlertBusy] = useState(false);

  // ON saves this client's subscription for this plan; OFF cancels it. One
  // request, one plan — subscribing here can never enroll another plan.
  const handleToggleAvailabilityAlert = async () => {
    if (!isAuthenticated()) {
      sessionStorage.setItem('intendedUrl', `/plans/${planId}`);
      navigate('/login');
      return;
    }
    if (alertBusy) return;
    const next = !alertSubscribed;
    setAlertBusy(true);
    try {
      const response = await api.post(`/client/plans/${planId}/availability-subscription`, { enabled: next });
      const subscribed = response.data?.subscription?.subscribed === true;
      // The server reports whether the plan is bookable RIGHT NOW, so the client
      // is told when the alert will actually fire instead of assuming it is
      // immediate.
      const planAvailableNow = response.data?.subscription?.planAvailableNow === true;
      setPlanAlertSubscribed(planId, subscribed);
      // The plan payload is cached per auth scope: drop it so a stale copy can
      // never show the previous choice on the next visit.
      invalidate(planDetailCacheKey(planId, true));
      setToast({
        type: 'success',
        message: subscribed
          ? (planAvailableNow
              ? "Saved. This plan is bookable right now, so you'll only be alerted if it fills up and opens again."
              : "You'll get one alert when this plan opens.")
          : 'Availability alerts turned off for this plan.',
      });
      setTimeout(() => setToast(null), 3500);
    } catch (err) {
      setToast({ type: 'error', message: err.response?.data?.error || 'Could not update your notification setting.' });
      setTimeout(() => setToast(null), 3500);
    } finally {
      setAlertBusy(false);
    }
  };

  // Open Plan Chat: authenticated clients open the modal directly; logged-out
  // visitors are sent to login and returned to this same plan (with ?chat=1) so
  // the conversation opens automatically after they sign in.
  const handleOpenChat = () => {
    if (isAuthenticated()) {
      setChatOpen(true);
    } else {
      sessionStorage.setItem('intendedUrl', `/plans/${planId}?chat=1`);
      navigate('/login');
    }
  };

  const fetchPlan = useCallback(async () => {
    // Smart Data Persistence: cache each plan detail by id + auth scope so a
    // revisit opens instantly while the server copy is revalidated. The key is
    // shared with the listing's prefetch (services/planCache), so a warm entry
    // is reused and an in-flight prefetch is shared instead of duplicated.
    const authed = isAuthenticated();
    const key = planDetailCacheKey(planId, authed);
    const endpoint = authed ? `/client/plans/${planId}` : `/public/plans/${planId}`;
    const buildPlanPayload = async () => {
      const response = await api.get(endpoint);
      return { plan: response.data.plan };
    };
    // A cached payload seeds the shared alert store only when the plan's state
    // is still unknown; a freshly fetched payload is authoritative and always
    // updates it.
    const applyPlanPayload = (p, options) => {
      if (!p) return;
      setPlan(p.plan);
      setError(null);
      hydratePlanAlert(planId, p.plan, options);
    };

    const cached = readCache(key);
    if (cached) { applyPlanPayload(cached, { onlyIfUnknown: true }); setLoading(false); }
    // A prefetch from the listing may have just produced this entry. Serving it
    // avoids an immediate duplicate request; older entries still revalidate.
    const entry = readCacheEntry(key);
    if (entry && Date.now() - entry.ts < PLAN_DETAIL_FRESH_MS) {
      setLoading(false);
      return;
    }
    try {
      const fresh = await cachedFetch(key, buildPlanPayload);
      applyPlanPayload(fresh);
    } catch (err) {
      // Unlisted or removed plans answer 404: drop the cached copy so a stale,
      // no-longer-bookable plan is never shown again.
      if (err.response?.status === 404) {
        invalidate(key);
        setPlan(null);
        setError(err.response?.data?.error || 'This plan is no longer available.');
        return;
      }
      if (cached) {
        setToast({ type: 'error', message: 'Showing saved plan — could not refresh.' });
        setTimeout(() => setToast(null), 3000);
      } else {
        setError(err.response?.data?.error || 'Failed to load plan');
      }
    } finally {
      setLoading(false);
    }
  }, [planId]);

  useEffect(() => {
    fetchPlan();
  }, [fetchPlan]);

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

  // Auto-open Plan Chat when arriving back from login with ?chat=1 (or a direct
  // deep link). Only for authenticated clients; the flag is then cleared.
  useEffect(() => {
    if (searchParams.get('chat') === '1') {
      if (isAuthenticated()) {
        setChatOpen(true);
      }
      searchParams.delete('chat');
      setSearchParams(searchParams, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  // One-shot muted autoplay attempt for the current direct video.
  // Failure-safe: if the browser blocks autoplay, the catch is a no-op and the
  // poster + native play control remain usable. Never retries aggressively.
  useEffect(() => {
    const el = primaryVideoRef.current;
    if (!el) return;
    el.muted = true; // guard against React's muted-attribute quirk
    const p = el.play();
    if (p && typeof p.catch === 'function') p.catch(() => {});
  }, [plan, currentMediaIdx, failedVideoUrl]);

  // Check if already in cart when plan loads
  useEffect(() => {
    if (plan && isInCart(plan._id || plan.id || planId)) {
      setAddedToCart(true);
    }
  }, [plan, planId, isInCart]);

  const handleAddToCart = () => {
    if (!plan) return;
    addToCart({
      id: plan._id || plan.id || planId,
      title: plan.title,
      offerPrice: plan.offerPrice,
      creditCost: plan.creditCost,
      upiPrice: plan.upiPrice ?? null,
      originalPrice: plan.originalPrice,
      icon: plan.icon,
      featureImage: plan.featureImage,
      categoryName: plan.categoryName,
    });
    setAddedToCart(true);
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
    if (days > 0) return `${days}d ${hours}h left`;
    return `${hours}h left`;
  };

  const getVideoEmbedUrl = (url) => {
    if (!url) return null;
    const ytMatch = url.match(/(?:youtube\.com\/(?:[^\/]+\/.+\/|(?:v|e(?:mbed)?)\/|.*[?&]v=)|youtu\.be\/)([^"&?\/\s]{11})/);
    if (ytMatch) return `https://www.youtube.com/embed/${ytMatch[1]}`;
    const vimeoMatch = url.match(/vimeo\.com\/(?:channels\/(?:\w+\/)?|groups\/(?:[^\/]*)\/videos\/|album\/(?:\d+)\/video\/|video\/|)(\d+)(?:$|\/|\?)/);
    if (vimeoMatch) return `https://player.vimeo.com/video/${vimeoMatch[1]}`;
    return url;
  };

  // Skeleton Loader
  if (loading) {
    return (
      <div style={{ minHeight: '100vh', backgroundColor: '#f8f9fa' }}>
        <Header />
        <div style={{ maxWidth: '680px', margin: '0 auto', padding: '20px 16px', paddingBottom: 'calc(240px + env(safe-area-inset-bottom))' }}>
          <div style={{ width: '100%', aspectRatio: '1 / 1', backgroundColor: '#e9ecef', borderRadius: '24px', animation: 'shimmer 1.5s infinite', marginBottom: '20px' }} />
          <div style={{ backgroundColor: '#fff', borderRadius: '24px', padding: '24px' }}>
            <div style={{ width: '40%', height: '28px', backgroundColor: '#e9ecef', borderRadius: '8px', animation: 'shimmer 1.5s infinite', marginBottom: '16px' }} />
            <div style={{ width: '80%', height: '32px', backgroundColor: '#e9ecef', borderRadius: '8px', animation: 'shimmer 1.5s infinite', marginBottom: '16px' }} />
            <div style={{ width: '100%', height: '80px', backgroundColor: '#e9ecef', borderRadius: '8px', animation: 'shimmer 1.5s infinite' }} />
          </div>
        </div>
        <style>{`@keyframes shimmer { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }`}</style>
      </div>
    );
  }

  // Error State
  if (error || !plan) {
    return (
      <div style={{ minHeight: '100vh', backgroundColor: '#f8f9fa' }}>
        <Header />
        <div style={{ maxWidth: '400px', margin: '0 auto', padding: '80px 24px', textAlign: 'center' }}>
          <div style={{ fontSize: '64px', marginBottom: '20px' }}>😔</div>
          <h2 style={{ fontSize: '20px', fontWeight: '700', color: '#1a1a2e', marginBottom: '12px' }}>Plan not found</h2>
          <p style={{ fontSize: '15px', color: '#6c757d', marginBottom: '28px' }}>{error || 'This plan may have been removed.'}</p>
          <button onClick={() => navigate(-1)} style={{ padding: '14px 32px', backgroundColor: '#28a745', color: '#fff', fontSize: '15px', fontWeight: '600', borderRadius: '14px', border: 'none', cursor: 'pointer' }}>
            Back to Marketplace
          </button>
        </div>
      </div>
    );
  }

  const mediaArray = Array.isArray(plan.planMedia) ? plan.planMedia : [];
  // VIDEO-FIRST: when the plan has a video, move the first video to position 0 so it
  // becomes the primary media. Image-only plans keep the exact same array/rendering.
  const firstVideoIdx = mediaArray.findIndex(m => m?.type === 'video');
  const orderedMedia = firstVideoIdx > 0
    ? [mediaArray[firstVideoIdx], ...mediaArray.slice(0, firstVideoIdx), ...mediaArray.slice(firstVideoIdx + 1)]
    : mediaArray;
  // Poster/fallback image: the existing plan image (first image/GIF media, else featureImage)
  const posterImage = (mediaArray.find(m => (m?.type === 'image' || m?.type === 'gif') && m?.url)?.url) || plan.featureImage || null;
  const currentMedia = orderedMedia[currentMediaIdx];
  const currentVideoFailed = currentMedia?.type === 'video' && failedVideoUrl && currentMedia.url === failedVideoUrl;
  const countdown = formatCountdown(plan.countdownEndDate);
  // Two independent price denominations. The credit price comes from the plan's
  // credit fields; the UPI price is its own configured rupee amount. Neither is
  // converted into the other, so no strike-through, discount percentage or savings
  // comparison is derived between them.
  const creditsPrice = plan.offerPrice != null
    ? plan.offerPrice
    : (plan.showCreditsToClient !== false ? (plan.creditCost ?? 0) : null);
  const hasUpiPrice = typeof plan.upiPrice === 'number' && plan.upiPrice >= 1;
  // Purchase mode decides whether this Plan can be checked out at all. A
  // monthly EXTERNAL_BILLING Plan stays visible but is invoiced outside the
  // app, so it never enters the cart; every other Plan is a normal checkout.
  const purchaseMode = plan.purchaseMode === 'EXTERNAL_BILLING'
    ? 'EXTERNAL_BILLING'
    : 'DIRECT';
  const canCheckoutOnline = purchaseMode === 'DIRECT';
  const enquiryOnlyCopy = {
    label: 'Monthly Service',
    cta: 'Contact Us',
    message: 'This Plan is billed monthly outside the app. There is no online checkout, subscription or automatic renewal for it.',
  };

  // Admin-configured plan content. Empty values hide their sections entirely;
  // nothing is defaulted or invented for legacy plans.
  const includedItems = (Array.isArray(plan.planIncluded) ? plan.planIncluded : []).filter(Boolean);
  const excludedItems = (Array.isArray(plan.planExcluded) ? plan.planExcluded : []).filter(Boolean);
  const deliveryDays = Number.isInteger(plan.deliveryDuration) && plan.deliveryDuration > 0
    ? plan.deliveryDuration
    : null;
  const revisionCount = Number.isInteger(plan.planRevisions) && plan.planRevisions >= 0
    ? plan.planRevisions
    : null;
  const sampleMedia = mediaArray.filter(m => m && m.url);
  const activeSampleIndex = sampleMedia[sampleIdx] ? sampleIdx : 0;
  const activeSample = sampleMedia[activeSampleIndex] || null;
  const alreadyInCart = addedToCart || isInCart(plan._id || plan.id || planId);
  // Booking control: when closed (daily capacity reached or Admin closed it)
  // the customer sees ONLY the configured status text. No capacity number,
  // order count or remaining-slot figure is ever rendered.
  const bookingClosed = plan.booking?.available === false;
  // Display-only label: the booking verdict above is untouched.
  const bookingStatusText = bookingClosed ? bookingUnavailableLabel(plan.booking.statusText) : null;

  return (
    // Bottom spacing must clear BOTH fixed layers — the 64px bottom nav plus the
    // ~77px action bar sitting above it — then leave real breathing room, so the
    // last section (Work Samples) always scrolls fully above the bar. The
    // safe-area inset is added on top for notched devices.
    <div style={{ minHeight: '100vh', backgroundColor: '#f8f9fa', paddingBottom: 'calc(240px + env(safe-area-inset-bottom))' }}>
      <Header />
      
      {/* Toast */}
      {toast && (
        <div style={{ 
          position: 'fixed', top: '80px', left: '50%', transform: 'translateX(-50%)', 
          backgroundColor: toast.type === 'error' ? '#dc3545' : '#28a745', 
          color: '#fff', padding: '14px 28px', borderRadius: '16px', 
          fontSize: '14px', fontWeight: '600', boxShadow: '0 8px 32px rgba(0,0,0,0.2)', 
          zIndex: 1000 
        }}>
          {toast.message}
        </div>
      )}
      
      <div style={{ maxWidth: '680px', margin: '0 auto', padding: '20px 16px' }}>
        
        {/* Back Button */}
        <button 
          onClick={() => navigate(-1)} 
          style={{ 
            display: 'inline-flex', alignItems: 'center', gap: '8px', 
            padding: '12px 18px', backgroundColor: '#fff', border: 'none', borderRadius: '14px', 
            fontSize: '14px', fontWeight: '600', color: '#495057', cursor: 'pointer', 
            marginBottom: '20px', boxShadow: '0 2px 8px rgba(0,0,0,0.06)' 
          }}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M19 12H5M12 19l-7-7 7-7" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          Back
        </button>

        {/* Media Gallery - Full Width */}
        <div style={{ 
          backgroundColor: '#fff', borderRadius: '24px', overflow: 'hidden', 
          boxShadow: '0 4px 20px rgba(0,0,0,0.08)', marginBottom: '20px' 
        }}>
          {/* Square thumbnail frame matching the Plan List */}
          <MediaFrame ratio="1 / 1" style={{ borderRadius: 'inherit' }}>
            {orderedMedia.length > 0 ? (
              <>
                {currentMedia?.type === 'video' && !currentVideoFailed ? (
                  (() => {
                    const embedUrl = getVideoEmbedUrl(currentMedia.url);
                    if (embedUrl?.includes('embed') || embedUrl?.includes('player.vimeo')) {
                      return <iframe src={embedUrl} style={{ width: '100%', height: '100%', border: 'none' }} allowFullScreen />;
                    }
                    // Direct video: muted autoplay, inline, native controls, existing image as poster.
                    // preload="metadata" keeps initial bytes minimal; CDN streams the rest via range requests.
                    return (
                      <video
                        key={embedUrl}
                        ref={primaryVideoRef}
                        src={embedUrl}
                        poster={posterImage || undefined}
                        autoPlay
                        muted
                        loop
                        playsInline
                        controls
                        preload="metadata"
                        onError={() => setFailedVideoUrl(currentMedia.url)}
                        style={{ ...planMediaFit, objectFit: 'cover' }}
                      />
                    );
                  })()
                ) : currentVideoFailed && posterImage && posterImage !== currentMedia?.url ? (
                  // Video failed to load/play — graceful fallback to the existing image
                  <img src={posterImage} alt={plan.title} style={{ ...planMediaFit, objectFit: 'cover' }} />
                ) : currentVideoFailed ? (
                  // Video failed and no separate image exists — keep the placeholder, never a broken box
                  <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', backgroundColor: '#e9ecef' }}>
                    <span style={{ fontSize: '80px', opacity: 0.4 }}>📦</span>
                  </div>
                ) : (
                  <img src={orderedMedia[currentMediaIdx]?.url} alt={plan.title} style={{ ...planMediaFit, objectFit: 'cover' }} loading="lazy" />
                )}
                
                {/* Navigation Arrows */}
                {orderedMedia.length > 1 && (
                  <>
                    <button 
                      onClick={() => setCurrentMediaIdx(prev => prev > 0 ? prev - 1 : orderedMedia.length - 1)} 
                      style={{ 
                        position: 'absolute', left: '16px', top: '50%', transform: 'translateY(-50%)', 
                        width: '44px', height: '44px', borderRadius: '50%', 
                        backgroundColor: 'rgba(255,255,255,0.95)', border: 'none', cursor: 'pointer', 
                        boxShadow: '0 4px 16px rgba(0,0,0,0.15)', display: 'flex', alignItems: 'center', justifyContent: 'center'
                      }}
                    >
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#1a1a2e" strokeWidth="2.5">
                        <path d="M15 18l-6-6 6-6" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    </button>
                    <button 
                      onClick={() => setCurrentMediaIdx(prev => prev < orderedMedia.length - 1 ? prev + 1 : 0)} 
                      style={{ 
                        position: 'absolute', right: '16px', top: '50%', transform: 'translateY(-50%)', 
                        width: '44px', height: '44px', borderRadius: '50%', 
                        backgroundColor: 'rgba(255,255,255,0.95)', border: 'none', cursor: 'pointer', 
                        boxShadow: '0 4px 16px rgba(0,0,0,0.15)', display: 'flex', alignItems: 'center', justifyContent: 'center'
                      }}
                    >
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#1a1a2e" strokeWidth="2.5">
                        <path d="M9 18l6-6-6-6" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    </button>
                  </>
                )}
                
                {/* Dots Navigation */}
                {orderedMedia.length > 1 && (
                  <div style={{ position: 'absolute', bottom: '20px', left: '50%', transform: 'translateX(-50%)', display: 'flex', gap: '10px' }}>
                    {orderedMedia.map((_, idx) => (
                      <button 
                        key={idx} 
                        onClick={() => setCurrentMediaIdx(idx)} 
                        style={{ 
                          width: '10px', height: '10px', borderRadius: '50%', border: 'none', cursor: 'pointer', 
                          backgroundColor: idx === currentMediaIdx ? '#fff' : 'rgba(255,255,255,0.5)', 
                          boxShadow: '0 2px 8px rgba(0,0,0,0.3)',
                          transition: 'all 0.2s'
                        }} 
                      />
                    ))}
                  </div>
                )}
                
                {/* Media Counter */}
                {orderedMedia.length > 1 && (
                  <div style={{ 
                    position: 'absolute', top: '16px', left: '16px', 
                    backgroundColor: 'rgba(0,0,0,0.6)', color: '#fff', 
                    padding: '8px 14px', borderRadius: '12px', fontSize: '13px', fontWeight: '600' 
                  }}>
                    {currentMediaIdx + 1}/{orderedMedia.length}
                  </div>
                )}
              </>
            ) : plan.featureImage ? (
              <img src={plan.featureImage} alt={plan.title} style={{ ...planMediaFit, objectFit: 'cover' }} loading="lazy" />
            ) : (
              <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', backgroundColor: '#e9ecef' }}>
                <span style={{ fontSize: '80px', opacity: 0.4 }}>📦</span>
              </div>
            )}
            
            {/* Countdown Badge */}
            {countdown && (
              <div style={{ 
                position: 'absolute', top: '16px', right: '16px', 
                backgroundColor: '#ff6b35', color: '#fff', 
                padding: '10px 18px', borderRadius: '14px', 
                fontSize: '14px', fontWeight: '700',
                display: 'flex', alignItems: 'center', gap: '6px',
                boxShadow: '0 4px 16px rgba(255,107,53,0.4)'
              }}>
                🔥 {countdown}
              </div>
            )}
          </MediaFrame>
        </div>

        {/* Main Plan Information */}
        <div style={{ backgroundColor: '#fff', borderRadius: '24px', padding: '26px', boxShadow: '0 4px 20px rgba(0,0,0,0.08)', marginBottom: '20px' }}>
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '10px', marginBottom: '16px' }}>
            {plan.categoryName && (
              <div style={{ 
                display: 'inline-flex', alignItems: 'center', gap: '8px', 
                padding: '8px 15px', backgroundColor: plan.categoryColor || '#28a745', color: '#fff', 
                borderRadius: '999px', fontSize: '13px', fontWeight: '600' 
              }}>
                {plan.categoryIcon && <span style={{ fontSize: '15px' }}>{plan.categoryIcon}</span>}
                {plan.categoryName}
              </div>
            )}
            {plan.quantity && plan.showQuantityToClient && (
              <div style={{ 
                display: 'inline-flex', alignItems: 'center', gap: '7px', 
                padding: '8px 14px', backgroundColor: '#eef2ff', color: '#4338ca', 
                borderRadius: '999px', fontSize: '13px', fontWeight: '600' 
              }}>
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M21 16V8a2 2 0 00-1-1.73l-7-4a2 2 0 00-2 0l-7 4A2 2 0 003 8v8a2 2 0 001 1.73l7 4a2 2 0 002 0l7-4A2 2 0 0021 16z" strokeLinecap="round" strokeLinejoin="round" />
                  <path d="M3.27 6.96L12 12.01l8.73-5.05M12 22.08V12" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                Quantity: {plan.quantity}
              </div>
            )}
          </div>

          <h1 style={{ fontSize: 'clamp(22px, 4.5vw, 30px)', fontWeight: '800', color: '#1a1a2e', margin: '0 0 14px', lineHeight: 1.25, letterSpacing: '-0.02em' }}>
            {plan.title}
          </h1>

          {plan.description && (
            <div 
              className="plan-description"
              style={{ fontSize: '15.5px', color: '#495057', margin: '0 0 22px', lineHeight: 1.7 }}
              dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(plan.description) }}
            />
          )}

          {/* Pricing Block — two independent payment options. Each amount is
              charged in its own unit; nothing here is converted, struck through or
              discounted against the other option. */}
          <div style={{ 
            padding: '20px 22px', backgroundColor: '#f8fafc', border: '1px solid #eef2f7', 
            borderRadius: '18px' 
          }}>
            <div style={{ fontSize: '12px', color: '#6c757d', marginBottom: '12px', fontWeight: '700', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
              {canCheckoutOnline ? 'Payment Options' : enquiryOnlyCopy.label}
            </div>
            {!canCheckoutOnline && (
              <p style={{ margin: 0, fontSize: 14, color: '#475569', lineHeight: 1.6 }}>
                {enquiryOnlyCopy.message}
              </p>
            )}
            {canCheckoutOnline && (
            <>
            <div style={{ display: 'grid', gap: '12px' }}>
              {creditsPrice != null && (
                <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '13px', fontWeight: '700', color: '#475569' }}>Credits Payment</span>
                  <span style={{ fontSize: 'clamp(22px, 6vw, 30px)', fontWeight: '800', color: '#16a34a', lineHeight: 1.1 }}>
                    {creditsPrice.toLocaleString('en-IN')} <span style={{ fontSize: '14px', fontWeight: '600', color: '#15803d' }}>Credits</span>
                  </span>
                </div>
              )}
              {hasUpiPrice && (
                <div style={{ 
                  display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap',
                  borderTop: creditsPrice != null ? '1px solid #e2e8f0' : 'none', paddingTop: creditsPrice != null ? '12px' : 0
                }}>
                  <span style={{ fontSize: '13px', fontWeight: '700', color: '#475569' }}>UPI Payment</span>
                  <span style={{ fontSize: 'clamp(22px, 6vw, 30px)', fontWeight: '800', color: '#0f172a', lineHeight: 1.1 }}>
                    ₹{plan.upiPrice.toLocaleString('en-IN', { maximumFractionDigits: 2 })}
                  </span>
                </div>
              )}
            </div>
            <p style={{ margin: '12px 0 0', fontSize: 12, color: '#94a3b8', lineHeight: 1.5 }}>
              Two independent payment options — credits and rupees are never converted into each other.
            </p>
            </>
            )}
          </div>

          {/* NOTIFY ME WHEN AVAILABLE — client-controlled, per plan. Shown
              while this plan is not bookable, and also when this client
              already has an alert saved so they can see or undo it.
              Alerts are TRANSITION based: a subscription taken while the plan
              is bookable stays silent until it fills up and opens again. */}
          {(bookingClosed || alertSubscribed) && (
            <div
              className="plan-alert-card"
              style={{
                marginTop: '14px', padding: '13px 14px', backgroundColor: '#fff',
                border: alertSubscribed ? '1px solid #86efac' : '1px solid #e2e8f0',
                borderRadius: '16px', boxShadow: '0 2px 10px rgba(15,23,42,0.04)',
              }}
            >
              <div className="plan-alert-head">
                <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke={alertSubscribed ? '#16a34a' : '#475569'} strokeWidth="2" aria-hidden="true" style={{ flexShrink: 0 }}>
                  <path d="M18 8a6 6 0 10-12 0c0 7-3 9-3 9h18s-3-2-3-9" strokeLinecap="round" strokeLinejoin="round" />
                  <path d="M13.7 21a2 2 0 01-3.4 0" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                <div className="plan-alert-heading">
                  <span className="plan-alert-title">Notify Me When Available</span>
                  <span className={`plan-alert-status${alertSubscribed ? ' is-on' : ''}`}>
                    {alertBusy
                      ? 'Saving…'
                      : alertSubscribed
                        ? (bookingClosed ? "On — we'll alert you once" : 'On — fires only after it reopens')
                        : 'Off'}
                  </span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={alertSubscribed}
                  aria-label="Notify me when this plan is available"
                  disabled={alertBusy}
                  onClick={handleToggleAvailabilityAlert}
                  className={`plan-alert-switch${alertSubscribed ? ' is-on' : ''}`}
                >
                  <span className="plan-alert-knob">
                    {alertBusy && <span className="plan-alert-spin" aria-hidden="true" />}
                  </span>
                </button>
              </div>
              <p className="plan-alert-copy">
                {bookingClosed
                  ? <>This plan is full right now. We will send you <strong>one</strong> alert when a booking slot opens. No repeated reminders.</>
                  : <>This plan is bookable right now. Your alert only fires after it fills up and opens again — <strong>no</strong> alert is sent while it stays available.</>}
              </p>
            </div>
          )}

          <PlanTerms plan={plan} />
          {/* Legacy public notes stay visible without duplicating the structured list */}
          {plan.publicNotes && (
            <div style={{ marginTop: '22px' }}>
              <div style={{ fontSize: '12px', color: '#6c757d', marginBottom: '8px', fontWeight: '700', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                {includedItems.length > 0 ? 'Plan Notes' : "What's Included"}
              </div>
              <p style={{ fontSize: '15px', color: '#495057', lineHeight: 1.7, margin: 0, whiteSpace: 'pre-wrap' }}>
                {plan.publicNotes}
              </p>
            </div>
          )}
        </div>

        {/* Included / Excluded — rendered only from admin-entered values */}
        {(includedItems.length > 0 || excludedItems.length > 0) && (
          <div className="plan-inclusions-grid" style={{
            display: 'grid', 
            gridTemplateColumns: (includedItems.length > 0 && excludedItems.length > 0) ? 'repeat(2, minmax(0, 1fr))' : '1fr',
            gap: '14px', marginBottom: '20px' 
          }}>
            {includedItems.length > 0 && (
              <div className="plan-inclusion-card" style={{ backgroundColor: '#fff', borderRadius: '20px', padding: '22px', boxShadow: '0 4px 20px rgba(0,0,0,0.06)', borderTop: '4px solid #22c55e' }}>
                <div className="plan-inclusion-header" style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '16px' }}>
                  <div className="plan-inclusion-icon" style={{ width: '36px', height: '36px', borderRadius: '11px', backgroundColor: '#dcfce7', color: '#16a34a', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                      <path d="M20 6L9 17l-5-5" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </div>
                  <h2 style={{ fontSize: '16px', fontWeight: '800', color: '#14532d', margin: 0 }}>What's Included</h2>
                </div>
                <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '11px' }}>
                  {includedItems.map((item, idx) => (
                    <li key={idx} style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', fontSize: '14.5px', color: '#334155', lineHeight: 1.55 }}>
                      <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#16a34a" strokeWidth="2.5" style={{ flexShrink: 0, marginTop: '2px' }}>
                        <path d="M20 6L9 17l-5-5" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {excludedItems.length > 0 && (
              <div className="plan-inclusion-card" style={{ backgroundColor: '#fff', borderRadius: '20px', padding: '22px', boxShadow: '0 4px 20px rgba(0,0,0,0.06)', borderTop: '4px solid #ef4444' }}>
                <div className="plan-inclusion-header" style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '16px' }}>
                  <div className="plan-inclusion-icon" style={{ width: '36px', height: '36px', borderRadius: '11px', backgroundColor: '#fee2e2', color: '#dc2626', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                      <path d="M18 6L6 18M6 6l12 12" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </div>
                  <h2 style={{ fontSize: '16px', fontWeight: '800', color: '#7f1d1d', margin: 0 }}>Not Included</h2>
                </div>
                <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '11px' }}>
                  {excludedItems.map((item, idx) => (
                    <li key={idx} style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', fontSize: '14.5px', color: '#475569', lineHeight: 1.55 }}>
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#ef4444" strokeWidth="2.5" style={{ flexShrink: 0, marginTop: '2px' }}>
                        <path d="M18 6L6 18M6 6l12 12" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        {/* Delivery Time & Revisions — only confirmed, admin-configured values */}
        {(deliveryDays !== null || revisionCount !== null) && (
          <div style={{ 
            backgroundColor: '#fff', borderRadius: '20px', padding: '20px 22px', marginBottom: '20px', 
            boxShadow: '0 4px 20px rgba(0,0,0,0.06)', display: 'grid', 
            gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '18px' 
          }}>
            {deliveryDays !== null && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '13px' }}>
                <div style={{ width: '46px', height: '46px', borderRadius: '14px', backgroundColor: '#eef2ff', color: '#4f46e5', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <circle cx="12" cy="12" r="9" />
                    <path d="M12 7v5l3 2" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </div>
                <div>
                  <div style={{ fontSize: '12px', fontWeight: '700', color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Estimated Delivery</div>
                  <div style={{ fontSize: '16px', fontWeight: '800', color: '#1a1a2e', marginTop: '2px' }}>
                    {deliveryDays} working day{deliveryDays === 1 ? '' : 's'}
                  </div>
                </div>
              </div>
            )}
            {revisionCount !== null && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '13px' }}>
                <div style={{ width: '46px', height: '46px', borderRadius: '14px', backgroundColor: '#f0fdf4', color: '#16a34a', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M23 4v6h-6M1 20v-6h6" strokeLinecap="round" strokeLinejoin="round" />
                    <path d="M3.51 9a9 9 0 0114.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0020.49 15" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </div>
                <div>
                  <div style={{ fontSize: '12px', fontWeight: '700', color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Revisions</div>
                  <div style={{ fontSize: '16px', fontWeight: '800', color: '#1a1a2e', marginTop: '2px' }}>
                    {revisionCount === 0 ? 'No revisions' : `${revisionCount} revision${revisionCount === 1 ? '' : 's'}`}
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Talk to Our Team — reuses the existing Plan Inquiry chat */}
        <div style={{ 
          position: 'relative', overflow: 'hidden', borderRadius: '24px', padding: '32px 24px', marginBottom: '20px', 
          background: 'linear-gradient(135deg, #4f46e5 0%, #6d28d9 60%, #7c3aed 100%)', 
          boxShadow: '0 12px 32px rgba(79,70,229,0.28)', textAlign: 'center', color: '#fff' 
        }}>
          <div style={{ position: 'absolute', top: '-60px', right: '-40px', width: '160px', height: '160px', borderRadius: '50%', backgroundColor: 'rgba(255,255,255,0.08)', pointerEvents: 'none' }} />
          <div style={{ position: 'absolute', bottom: '-70px', left: '-30px', width: '150px', height: '150px', borderRadius: '50%', backgroundColor: 'rgba(255,255,255,0.07)', pointerEvents: 'none' }} />
          <div style={{ position: 'relative' }}>
            <h2 style={{ fontSize: 'clamp(20px, 5vw, 26px)', fontWeight: '800', margin: '0 0 10px', letterSpacing: '-0.02em' }}>
              Have questions before booking?
            </h2>
            <p style={{ fontSize: '15px', lineHeight: 1.6, color: 'rgba(255,255,255,0.88)', margin: '0 auto 22px', maxWidth: '440px' }}>
              Talk to our team about your goals, scope and timelines. We'll help you choose the right plan.
            </p>
            <button
              onClick={handleOpenChat}
              className="plan-cta-primary"
              title="Chat with us about this plan"
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2z" />
              </svg>
              Talk to Our Team
            </button>
            {whatsappEnabled && inquiryNumber && (() => {
              const waLink = buildPlanInquiryLink(inquiryNumber, plan);
              if (!waLink) return null;
              return (
                <button
                  onClick={() => window.open(waLink, '_blank', 'noopener,noreferrer')}
                  className="plan-cta-wa"
                  title="Inquire on WhatsApp"
                >
                  <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z"/>
                  </svg>
                  Prefer WhatsApp?
                </button>
              );
            })()}
          </div>
        </div>

        {/* How It Works */}
        <div style={{ backgroundColor: '#fff', borderRadius: '24px', padding: '28px 22px', marginBottom: '20px', boxShadow: '0 4px 20px rgba(0,0,0,0.06)' }}>
          <div style={{ textAlign: 'center', marginBottom: '26px' }}>
            <div style={{ fontSize: '12px', fontWeight: '800', letterSpacing: '0.08em', textTransform: 'uppercase', color: '#6366f1', marginBottom: '6px' }}>Simple Process</div>
            <h2 style={{ fontSize: 'clamp(20px, 4.5vw, 25px)', fontWeight: '800', color: '#1a1a2e', margin: 0, letterSpacing: '-0.02em' }}>How It Works</h2>
          </div>
          <div className="how-it-works">
            <div className="how-it-works-line" aria-hidden="true" />
            {HOW_IT_WORKS_STEPS.map((step, idx) => (
              <div key={step.title} className="how-step">
                <div className="how-step-icon">
                  {step.icon}
                  <span className="how-step-number">{idx + 1}</span>
                </div>
                <div className="how-step-text">
                  <h3>{step.title}</h3>
                  <p>{step.description}</p>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Outcome / Work Samples — reuses the existing plan gallery media */}
        {sampleMedia.length > 0 && (
          <div style={{ backgroundColor: '#fff', borderRadius: '24px', padding: '24px 20px', marginBottom: '20px', boxShadow: '0 4px 20px rgba(0,0,0,0.06)' }}>
            <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: '12px', marginBottom: '16px' }}>
              <div>
                <div style={{ fontSize: '12px', fontWeight: '800', letterSpacing: '0.08em', textTransform: 'uppercase', color: '#6366f1', marginBottom: '6px' }}>Outcome</div>
                <h2 style={{ fontSize: 'clamp(19px, 4.5vw, 24px)', fontWeight: '800', color: '#1a1a2e', margin: 0, letterSpacing: '-0.02em' }}>Work Samples</h2>
              </div>
              {sampleMedia.length > 1 && (
                <span style={{ fontSize: '12px', fontWeight: '700', color: '#64748b', backgroundColor: '#f1f5f9', padding: '6px 11px', borderRadius: '999px', whiteSpace: 'nowrap' }}>
                  {activeSampleIndex + 1} / {sampleMedia.length}
                </span>
              )}
            </div>

            <MediaFrame style={{ borderRadius: '18px' }}>
              {activeSample && (activeSample.type === 'video' ? (() => {
                const embedUrl = getVideoEmbedUrl(activeSample.url);
                if (embedUrl?.includes('embed') || embedUrl?.includes('player.vimeo')) {
                  return <iframe src={embedUrl} title={`${plan.title} work sample`} style={{ width: '100%', height: '100%', border: 'none' }} allowFullScreen />;
                }
                return (
                  <video
                    key={embedUrl}
                    src={embedUrl}
                    poster={posterImage || undefined}
                    controls
                    playsInline
                    muted
                    preload="metadata"
                    style={planMediaFit}
                  />
                );
              })() : (
                <img src={activeSample.url} alt={`${plan.title} work sample`} style={planMediaFit} loading="lazy" />
              ))}

              {sampleMedia.length > 1 && (
                <>
                  <button
                    type="button"
                    className="plan-sample-arrow plan-sample-arrow-left"
                    onClick={() => setSampleIdx(prev => (prev > 0 ? prev - 1 : sampleMedia.length - 1))}
                    aria-label="Previous work sample"
                  >
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#1a1a2e" strokeWidth="2.5">
                      <path d="M15 18l-6-6 6-6" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    className="plan-sample-arrow plan-sample-arrow-right"
                    onClick={() => setSampleIdx(prev => (prev < sampleMedia.length - 1 ? prev + 1 : 0))}
                    aria-label="Next work sample"
                  >
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#1a1a2e" strokeWidth="2.5">
                      <path d="M9 18l6-6-6-6" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </button>
                </>
              )}
            </MediaFrame>

            {sampleMedia.length > 1 && (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px', marginTop: '14px' }}>
                {sampleMedia.map((_, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => setSampleIdx(idx)}
                    aria-label={`Show work sample ${idx + 1}`}
                    style={{
                      width: idx === activeSampleIndex ? '22px' : '8px', height: '8px', borderRadius: '999px',
                      border: 'none', cursor: 'pointer', padding: 0, transition: 'all 0.2s',
                      backgroundColor: idx === activeSampleIndex ? '#6366f1' : '#cbd5e1'
                    }}
                  />
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Fixed Bottom Action Bar — exactly two actions: Chat Now + Book Now */}
      <div className="plan-sticky-bar">
        <div className="plan-sticky-inner">
          <div className="plan-bar-price">
            <div style={{ fontSize: '11px', color: '#64748b', fontWeight: '600', marginBottom: '2px' }}>
              {canCheckoutOnline ? 'Payment Options' : enquiryOnlyCopy.label}
            </div>
            {!canCheckoutOnline && (
              <div style={{ fontSize: '12px', fontWeight: '700', color: '#0f172a', lineHeight: 1.3, maxWidth: '190px' }}>
                Invoiced monthly
              </div>
            )}
            {canCheckoutOnline && creditsPrice != null && (
              <div style={{ fontSize: '15px', fontWeight: '800', color: '#16a34a', lineHeight: 1.2, whiteSpace: 'nowrap' }}>
                {creditsPrice.toLocaleString('en-IN')} <span style={{ fontSize: '11px', fontWeight: '600', color: '#15803d' }}>credits</span>
              </div>
            )}
            {canCheckoutOnline && hasUpiPrice && (
              <div style={{ fontSize: '13px', fontWeight: '800', color: '#0f172a', lineHeight: 1.2, whiteSpace: 'nowrap' }}>
                ₹{plan.upiPrice.toLocaleString('en-IN', { maximumFractionDigits: 2 })} <span style={{ fontSize: '10px', fontWeight: '600', color: '#64748b' }}>UPI</span>
              </div>
            )}
          </div>

          {canCheckoutOnline && (
            <button
              type="button"
              className="plan-bar-btn plan-bar-chat"
              onClick={handleOpenChat}
              title="Chat with us about this plan"
            >
              <svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2z" />
              </svg>
              Chat Now
            </button>
          )}

          {!canCheckoutOnline ? (
            <button
              type="button"
              className="plan-bar-btn plan-bar-book"
              onClick={handleOpenChat}
              title="Contact us about monthly billing"
            >
              <svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2z" />
              </svg>
              {enquiryOnlyCopy.cta}
            </button>
          ) : bookingClosed ? (
            <div className="plan-bar-btn plan-bar-closed" role="status" aria-live="polite">
              <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <circle cx="12" cy="12" r="9" />
                <path d="M12 7v5l3 2" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              <span className="plan-bar-closed-text">{bookingStatusText}</span>
            </div>
          ) : (
            <button
              type="button"
              className="plan-bar-btn plan-bar-book"
              onClick={alreadyInCart ? () => navigate('/cart') : handleAddToCart}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
                <circle cx="9" cy="21" r="1" />
                <circle cx="20" cy="21" r="1" />
                <path d="M1 1h4l2.68 13.39a2 2 0 002 1.61h9.72a2 2 0 002-1.61L23 6H6" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              Book Now
            </button>
          )}
        </div>
      </div>

      <style>{`
        @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }

        /* Included / Excluded cards stay readable within equal-width columns. */
        .plan-inclusion-card { min-width: 0; }
        .plan-inclusion-header h2,
        .plan-inclusion-card li > span {
          min-width: 0;
          overflow-wrap: anywhere;
        }
        @media (max-width: 640px) {
          .plan-inclusions-grid { gap: 8px !important; }
          .plan-inclusion-card { padding: clamp(10px, 3vw, 14px) !important; }
          .plan-inclusion-header {
            align-items: flex-start !important;
            gap: 6px !important;
            margin-bottom: 10px !important;
          }
          .plan-inclusion-icon {
            width: 26px !important;
            height: 26px !important;
            border-radius: 8px !important;
          }
          .plan-inclusion-icon > svg { width: 14px; height: 14px; }
          .plan-inclusion-header h2 { font-size: 13px !important; line-height: 1.35; }
          .plan-inclusion-card ul { gap: 8px !important; }
          .plan-inclusion-card li {
            gap: 6px !important;
            font-size: 12px !important;
            line-height: 1.5 !important;
          }
          .plan-inclusion-card li > svg { width: 13px; height: 13px; }
        }

        /* Talk to Our Team CTA */
        .plan-cta-primary {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 9px;
          width: 100%;
          max-width: 340px;
          min-height: 52px;
          padding: 0 24px;
          border: none;
          border-radius: 16px;
          background: #fff;
          color: #4338ca;
          font-size: 15px;
          font-weight: 800;
          cursor: pointer;
          box-shadow: 0 8px 22px rgba(15,23,42,0.18);
          transition: transform 0.2s, box-shadow 0.2s;
        }
        .plan-cta-primary:hover { transform: translateY(-1px); box-shadow: 0 10px 26px rgba(15,23,42,0.24); }
        .plan-cta-primary:active { transform: scale(0.98); }
        .plan-cta-wa {
          margin-top: 14px;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 7px;
          padding: 10px 18px;
          border-radius: 12px;
          border: 1px solid rgba(255,255,255,0.4);
          background: rgba(255,255,255,0.1);
          color: #fff;
          font-size: 13px;
          font-weight: 600;
          cursor: pointer;
          transition: background 0.2s;
        }
        .plan-cta-wa:hover { background: rgba(255,255,255,0.18); }

        /* How It Works */
        .how-it-works { position: relative; display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; }
        .how-it-works-line {
          position: absolute; top: 26px; left: 12%; right: 12%; height: 2px;
          background: linear-gradient(90deg, #c7d2fe, #a5b4fc, #c7d2fe); z-index: 0;
        }
        .how-step { position: relative; z-index: 1; text-align: center; padding: 0 4px; }
        .how-step-icon {
          position: relative; width: 52px; height: 52px; margin: 0 auto 12px;
          border-radius: 16px; background: linear-gradient(135deg, #eef2ff, #e0e7ff); color: #4f46e5;
          display: flex; align-items: center; justify-content: center;
          border: 2px solid #fff; box-shadow: 0 4px 12px rgba(79,70,229,0.16);
        }
        .how-step-number {
          position: absolute; top: -6px; right: -6px; width: 20px; height: 20px; border-radius: 50%;
          background: #4f46e5; color: #fff; font-size: 11px; font-weight: 700;
          display: flex; align-items: center; justify-content: center;
        }
        .how-step h3 { font-size: 14px; font-weight: 700; color: #1a1a2e; margin: 0 0 6px; line-height: 1.35; }
        .how-step p { font-size: 12.5px; color: #64748b; line-height: 1.5; margin: 0; }

        /* Work Samples carousel */
        .plan-sample-arrow {
          position: absolute; top: 50%; transform: translateY(-50%);
          width: 40px; height: 40px; border-radius: 50%; border: none; cursor: pointer;
          background: rgba(255,255,255,0.95); box-shadow: 0 4px 16px rgba(0,0,0,0.2);
          display: flex; align-items: center; justify-content: center;
        }
        .plan-sample-arrow-left { left: 12px; }
        .plan-sample-arrow-right { right: 12px; }

        /* Fixed action bar sits above the 64px app bottom nav */
        .plan-sticky-bar {
          position: fixed; left: 0; right: 0;
          bottom: calc(64px + env(safe-area-inset-bottom));
          z-index: 100; padding: 10px 14px;
          background: rgba(255,255,255,0.98);
          backdrop-filter: blur(16px);
          -webkit-backdrop-filter: blur(16px);
          border-top: 1px solid rgba(15,23,42,0.08);
          box-shadow: 0 -8px 28px rgba(15,23,42,0.12);
        }
        .plan-sticky-inner { max-width: 680px; margin: 0 auto; display: flex; align-items: center; gap: 8px; }
        .plan-bar-price { flex-shrink: 0; padding-right: 4px; }
        /* Chat Now and Book Now / Slot Full share one height and radius so the
           bar reads as a single, balanced action row. */
        .plan-bar-btn {
          box-sizing: border-box;
          display: flex; align-items: center; justify-content: center; gap: 7px;
          min-height: 48px; padding: 0 16px; border-radius: 14px;
          font-size: 14.5px; font-weight: 700; cursor: pointer; transition: transform 0.15s, box-shadow 0.2s;
        }
        .plan-bar-btn:active { transform: scale(0.98); }
        .plan-bar-chat { flex: 0 0 auto; background: #eef2ff; color: #4338ca; border: 1px solid #c7d2fe; }
        .plan-bar-book {
          flex: 1; min-width: 0; border: none; color: #fff;
          background: linear-gradient(135deg, #22c55e, #16a34a);
          box-shadow: 0 6px 18px rgba(22,163,74,0.3);
        }
        /* Booking unavailable: same footprint as Book Now, warning-toned so the
           status reads as a state instead of a disabled purchase button. */
        .plan-bar-closed {
          flex: 1; min-width: 0; padding: 0 12px;
          background: #fff7ed; color: #b45309; border: 1px solid #fed7aa;
          font-weight: 700; cursor: not-allowed; text-align: center;
        }
        .plan-bar-closed-text {
          min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        }
        /* Notify Me When Available — compact card, switch centred with the copy */
        .plan-alert-card { min-width: 0; }
        .plan-alert-head {
          display: flex; align-items: center; gap: 10px; min-width: 0;
        }
        .plan-alert-heading {
          flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px;
        }
        .plan-alert-title {
          font-size: 13.5px; font-weight: 800; color: #1a1a2e; line-height: 1.35;
          overflow-wrap: anywhere;
        }
        .plan-alert-status {
          font-size: 11.5px; font-weight: 700; color: #94a3b8; line-height: 1.3;
        }
        .plan-alert-status.is-on { color: #16a34a; }
        .plan-alert-copy {
          margin: 7px 0 0; font-size: 12.5px; color: #64748b; line-height: 1.5;
        }
        .plan-alert-switch {
          flex-shrink: 0; box-sizing: border-box; width: 44px; height: 26px; padding: 3px;
          border: none; border-radius: 999px; background: #cbd5e1; cursor: pointer;
          display: flex; align-items: center; transition: background 0.2s;
          -webkit-tap-highlight-color: transparent;
        }
        .plan-alert-switch.is-on { background: #16a34a; }
        .plan-alert-switch:disabled { opacity: 0.75; cursor: progress; }
        .plan-alert-knob {
          width: 20px; height: 20px; border-radius: 50%; background: #fff;
          box-shadow: 0 1px 4px rgba(15,23,42,0.25); transition: transform 0.2s;
          display: flex; align-items: center; justify-content: center;
        }
        .plan-alert-switch.is-on .plan-alert-knob { transform: translateX(18px); }
        .plan-alert-spin {
          width: 10px; height: 10px; border-radius: 50%;
          border: 2px solid #94a3b8; border-top-color: transparent;
          animation: spin 0.7s linear infinite;
        }

        @media (max-width: 640px) {
          .how-it-works { grid-template-columns: 1fr; gap: 18px; }
          .how-it-works-line { display: none; }
          .how-step { display: flex; align-items: flex-start; gap: 14px; text-align: left; padding: 0; }
          .how-step-icon { margin: 0; flex-shrink: 0; }
          .how-step h3 { margin-bottom: 4px; }
        }
        @media (max-width: 420px) {
          .plan-bar-price { display: none; }
          .plan-bar-btn { font-size: 13.5px; padding: 0 12px; }
          .plan-bar-chat { flex: 1; }
          .plan-alert-card { padding: 12px 12px !important; }
        }
        
        /* Rich Text Description Styling */
        .plan-description {
          white-space: pre-wrap;
          word-wrap: break-word;
        }
        .plan-description h1, .plan-description h2, .plan-description h3 {
          font-weight: 700;
          color: #1a1a2e;
          margin: 20px 0 12px;
          line-height: 1.3;
        }
        .plan-description h1 { font-size: 22px; }
        .plan-description h2 { font-size: 19px; }
        .plan-description h3 { font-size: 17px; }
        .plan-description h4 {
          font-size: 16px;
          font-weight: 600;
          color: #1a1a2e;
          margin: 18px 0 10px;
          line-height: 1.4;
        }
        .plan-description h1:first-child,
        .plan-description h2:first-child,
        .plan-description h3:first-child,
        .plan-description h4:first-child {
          margin-top: 0;
        }
        .plan-description h5 {
          font-size: 15px;
          font-weight: 600;
          color: #334155;
          margin: 16px 0 8px;
          line-height: 1.4;
        }
        .plan-description ul, .plan-description ol {
          margin: 14px 0;
          padding-left: 24px;
        }
        .plan-description li {
          margin: 8px 0;
          line-height: 1.65;
        }
        .plan-description p {
          margin: 14px 0;
          line-height: 1.7;
        }
        .plan-description p:first-child {
          margin-top: 0;
        }
        .plan-description p:last-child {
          margin-bottom: 0;
        }
        .plan-description strong, .plan-description b {
          font-weight: 600;
          color: #1a1a2e;
        }
        .plan-description em, .plan-description i {
          font-style: italic;
        }
        .plan-description u {
          text-decoration: underline;
        }
        .plan-description a {
          color: #6366f1;
          text-decoration: underline;
        }
        .plan-description blockquote {
          border-left: 4px solid #e2e8f0;
          margin: 16px 0;
          padding: 12px 16px;
          background: #f8fafc;
          color: #475569;
        }
        .plan-description pre, .plan-description code {
          background: #f1f5f9;
          padding: 2px 6px;
          border-radius: 4px;
          font-family: monospace;
          font-size: 14px;
        }
        .plan-description pre {
          padding: 12px 16px;
          overflow-x: auto;
        }
      `}</style>

      <PlanChatModal
        plan={{ id: plan._id || plan.id || planId, title: plan.title }}
        open={chatOpen}
        onClose={() => setChatOpen(false)}
        // 64px bottom nav + ~76px fixed action bar + gap; keeps the minimized
        // chat bar clear of Chat Now / Book Now on every screen size.
        minimizedBottomOffset="calc(152px + env(safe-area-inset-bottom))"
      />
    </div>
  );
};

export default PlanDetail;
