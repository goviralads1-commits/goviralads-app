import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import Header from '../components/Header';
import api from '../services/api';
import DOMPurify from 'dompurify';
import { useCart } from '../context/CartContext';
import { isAuthenticated } from '../services/authService';
import { readCache, cachedFetch } from '../services/smartCache';
import { buildPlanInquiryLink } from '../utils/whatsappInquiry';
import PlanChatModal from '../components/PlanChatModal';

const PlanDetail = () => {
  const { planId } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { addToCart, isInCart, cartCount } = useCart();
  const [plan, setPlan] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [toast, setToast] = useState(null);
  const [currentMediaIdx, setCurrentMediaIdx] = useState(0);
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
    // revisit opens instantly while the server copy is revalidated.
    const authed = isAuthenticated();
    const key = `client::plandetail::v1::${authed ? 'auth' : 'guest'}::${planId}`;
    const endpoint = authed ? `/client/plans/${planId}` : `/public/plans/${planId}`;
    const buildPlanPayload = async () => {
      const response = await api.get(endpoint);
      return { plan: response.data.plan };
    };
    const applyPlanPayload = (p) => {
      if (!p) return;
      setPlan(p.plan);
      setError(null);
    };

    const cached = readCache(key);
    if (cached) { applyPlanPayload(cached); setLoading(false); }
    try {
      const fresh = await cachedFetch(key, buildPlanPayload);
      applyPlanPayload(fresh);
    } catch (err) {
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
        <div style={{ maxWidth: '680px', margin: '0 auto', padding: '20px 16px', paddingBottom: '120px' }}>
          <div style={{ width: '100%', aspectRatio: '4/3', backgroundColor: '#e9ecef', borderRadius: '24px', animation: 'shimmer 1.5s infinite', marginBottom: '20px' }} />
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
  // Poster/fallback image: the existing plan image (first image media, else featureImage)
  const posterImage = (mediaArray.find(m => m?.type === 'image' && m?.url)?.url) || plan.featureImage || null;
  const currentMedia = orderedMedia[currentMediaIdx];
  const currentVideoFailed = currentMedia?.type === 'video' && failedVideoUrl && currentMedia.url === failedVideoUrl;
  const countdown = formatCountdown(plan.countdownEndDate);
  const hasDiscount = plan.offerPrice && plan.creditCost && plan.offerPrice < plan.creditCost;
  const discountPercent = hasDiscount ? Math.round((1 - plan.offerPrice / plan.creditCost) * 100) : 0;
  const saveAmount = hasDiscount ? (plan.creditCost - plan.offerPrice) : 0;
  const displayPrice = plan.offerPrice || plan.creditCost || 0;

  return (
    <div style={{ minHeight: '100vh', backgroundColor: '#f8f9fa', paddingBottom: '100px' }}>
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
          <div style={{ position: 'relative', width: '100%', aspectRatio: '4/3', backgroundColor: '#f8f9fa' }}>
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
                        style={{ width: '100%', height: '100%', objectFit: 'cover', backgroundColor: '#000' }}
                      />
                    );
                  })()
                ) : currentVideoFailed && posterImage && posterImage !== currentMedia?.url ? (
                  // Video failed to load/play — graceful fallback to the existing image
                  <img src={posterImage} alt={plan.title} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                ) : currentVideoFailed ? (
                  // Video failed and no separate image exists — keep the placeholder, never a broken box
                  <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', backgroundColor: '#e9ecef' }}>
                    <span style={{ fontSize: '80px', opacity: 0.4 }}>📦</span>
                  </div>
                ) : (
                  <img src={orderedMedia[currentMediaIdx]?.url} alt={plan.title} style={{ width: '100%', height: '100%', objectFit: 'cover' }} loading="lazy" />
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
              <img src={plan.featureImage} alt={plan.title} style={{ width: '100%', height: '100%', objectFit: 'cover' }} loading="lazy" />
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
          </div>
        </div>

        {/* Content Card */}
        <div style={{ backgroundColor: '#fff', borderRadius: '24px', padding: '28px', boxShadow: '0 4px 20px rgba(0,0,0,0.08)', marginBottom: '20px' }}>
          
          {/* Category Badge */}
          {plan.categoryName && (
            <div style={{ 
              display: 'inline-flex', alignItems: 'center', gap: '8px', 
              padding: '8px 16px', backgroundColor: plan.categoryColor || '#28a745', color: '#fff', 
              borderRadius: '12px', fontSize: '13px', fontWeight: '600', marginBottom: '16px' 
            }}>
              {plan.categoryIcon && <span style={{ fontSize: '16px' }}>{plan.categoryIcon}</span>}
              {plan.categoryName}
            </div>
          )}

          <h1 style={{ fontSize: 'clamp(18px, 5vw, 26px)', fontWeight: '800', color: '#1a1a2e', margin: '0 0 12px', lineHeight: 1.3, letterSpacing: '-0.02em' }}>
            {plan.title}
          </h1>

          {plan.description && (
            <div 
              className="plan-description"
              style={{ fontSize: '16px', color: '#495057', margin: '0 0 24px', lineHeight: 1.7 }}
              dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(plan.description) }}
            />
          )}

          {/* Quantity Badge - Client-safe info only */}
          {plan.quantity && plan.showQuantityToClient && (
            <div style={{ 
              display: 'inline-flex', alignItems: 'center', gap: '8px', 
              padding: '12px 18px', backgroundColor: '#e8f5e9', borderRadius: '14px', 
              fontSize: '14px', fontWeight: '600', color: '#2e7d32', marginBottom: '24px' 
            }}>
              📦 Quantity: {plan.quantity}
            </div>
          )}

          {/* Pricing Block */}
          <div style={{ 
            padding: '24px', backgroundColor: '#f8f9fa', borderRadius: '20px', 
            marginBottom: '20px' 
          }}>
            <div style={{ fontSize: '13px', color: '#6c757d', marginBottom: '10px', fontWeight: '600', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              Price
            </div>
            {plan.offerPrice ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '14px', flexWrap: 'wrap' }}>
                  {plan.creditCost && plan.offerPrice < plan.creditCost && (
                    <span style={{ fontSize: '22px', color: '#adb5bd', textDecoration: 'line-through', fontWeight: '500' }}>
                      {plan.creditCost} credits
                    </span>
                  )}
                  <span style={{ fontSize: 'clamp(24px, 8vw, 40px)', fontWeight: '800', color: '#28a745' }}>
                    {plan.offerPrice} credits
                  </span>
                  {hasDiscount && (
                    <span style={{ 
                      padding: '6px 14px', backgroundColor: '#dc3545', color: '#fff', 
                      borderRadius: '10px', fontSize: '14px', fontWeight: '800' 
                    }}>
                      {discountPercent}% OFF
                    </span>
                  )}
                </div>
                {saveAmount > 0 && (
                  <span style={{ fontSize: '14px', color: '#16a34a', fontWeight: '600' }}>
                    You save {saveAmount} credits
                  </span>
                )}
              </div>
            ) : plan.showCreditsToClient !== false ? (
              <span style={{ fontSize: 'clamp(24px, 8vw, 40px)', fontWeight: '800', color: '#28a745' }}>
                {plan.creditCost || 0} credits
              </span>
            ) : null}
          </div>

          {/* Public Notes / What's Included */}
          {plan.publicNotes && (
            <div style={{ marginBottom: '20px' }}>
              <div style={{ fontSize: '13px', color: '#6c757d', marginBottom: '10px', fontWeight: '600', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                What's Included
              </div>
              <p style={{ fontSize: '15px', color: '#495057', lineHeight: 1.7, margin: 0, whiteSpace: 'pre-wrap' }}>
                {plan.publicNotes}
              </p>
            </div>
          )}
        </div>

        {/* Plan Support Chat — primary inquiry channel (authenticated clients) */}
        <button
          onClick={handleOpenChat}
          className="plan-chat-btn"
          title="Chat with us about this plan"
          style={{
            width: '100%', padding: '16px 20px', marginBottom: '12px',
            backgroundColor: '#667eea', color: '#fff',
            fontSize: '15px', fontWeight: '700', borderRadius: '16px',
            border: 'none', cursor: 'pointer',
            display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '10px',
            boxShadow: '0 2px 12px rgba(102,126,234,0.25)', transition: 'all 0.2s'
          }}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2z" />
          </svg>
          Chat with Us
        </button>

        {/* WhatsApp plan inquiry — hidden by default; shown only when an admin enabled it */}
        {whatsappEnabled && inquiryNumber && (() => {
          const waLink = buildPlanInquiryLink(inquiryNumber, plan);
          if (!waLink) return null;
          return (
            <button
              onClick={() => window.open(waLink, '_blank', 'noopener,noreferrer')}
              className="wa-inquiry-btn"
              title="Inquire on WhatsApp"
              style={{
                width: '100%', padding: '16px 20px', marginBottom: '20px',
                backgroundColor: '#fff', color: '#128C7E',
                fontSize: '15px', fontWeight: '700', borderRadius: '16px',
                border: '1px solid #d1fae5', cursor: 'pointer',
                display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '10px',
                boxShadow: '0 2px 12px rgba(0,0,0,0.05)', transition: 'all 0.2s'
              }}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="#25d366" aria-hidden="true">
                <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z"/>
              </svg>
              Inquire on WhatsApp
            </button>
          );
        })()}
      </div>

      {/* Fixed Bottom CTA - positioned above nav bar */}
      <div style={{ 
        position: 'fixed', bottom: '64px', left: 0, right: 0, 
        backgroundColor: '#fff', 
        padding: '16px 20px',
        boxShadow: '0 -4px 24px rgba(0,0,0,0.1)',
        zIndex: 100
      }}>
        <div style={{ maxWidth: '680px', margin: '0 auto', display: 'flex', alignItems: 'center', gap: '16px' }}>
          <div style={{ flex: 1 }}>
            <div style={{ fontSize: '13px', color: '#6c757d', marginBottom: '2px' }}>Total Price</div>
            <div style={{ fontSize: '24px', fontWeight: '800', color: '#28a745' }}>{displayPrice} credits</div>
          </div>
          {addedToCart || isInCart(plan._id || plan.id || planId) ? (
            <button
              onClick={() => navigate('/cart')}
              style={{
                flex: 1.5, padding: '18px 24px', 
                backgroundColor: '#6366f1', 
                color: '#fff',
                fontSize: '16px', fontWeight: '700', borderRadius: '16px', border: 'none',
                cursor: 'pointer', 
                display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '10px',
                boxShadow: '0 6px 20px rgba(99,102,241,0.4)',
                transition: 'all 0.2s'
              }}
            >
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <circle cx="9" cy="21" r="1" />
                <circle cx="20" cy="21" r="1" />
                <path d="M1 1h4l2.68 13.39a2 2 0 002 1.61h9.72a2 2 0 002-1.61L23 6H6" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              Go to Cart {cartCount > 0 && `(${cartCount})`}
            </button>
          ) : (
            <button
              onClick={handleAddToCart}
              style={{
                flex: 1.5, padding: '18px 24px', 
                backgroundColor: '#28a745', 
                color: '#fff',
                fontSize: '16px', fontWeight: '700', borderRadius: '16px', border: 'none',
                cursor: 'pointer', 
                display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '10px',
                boxShadow: '0 6px 20px rgba(40,167,69,0.4)',
                transition: 'all 0.2s'
              }}
            >
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <circle cx="9" cy="21" r="1" />
                <circle cx="20" cy="21" r="1" />
                <path d="M1 1h4l2.68 13.39a2 2 0 002 1.61h9.72a2 2 0 002-1.61L23 6H6" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              Add to Cart
            </button>
          )}
        </div>
      </div>

      <style>{`
        @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
        .wa-inquiry-btn:hover { background-color: #f0fdf4 !important; border-color: #25d366 !important; }
        .wa-inquiry-btn:active { transform: scale(0.98); }
        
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
      />
    </div>
  );
};

export default PlanDetail;
