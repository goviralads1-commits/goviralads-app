import React, { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import Header from '../components/Header';
import api from '../services/api';
import ReactQuill from 'react-quill';
import 'react-quill/dist/quill.snow.css';
import DOMPurify from 'dompurify';
import MediaUploader from '../components/MediaUploader';
import BookingMasterCard from '../components/BookingMasterCard';

// Plan content lists are edited as one item per line; blank lines are ignored.
const parsePlanList = (value) => String(value || '')
  .split('\n')
  .map(item => item.trim())
  .filter(Boolean)
  .slice(0, 30);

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
  const [plans, setPlans] = useState([]);
  const [categories, setCategories] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [toast, setToast] = useState(null);
  
  // Filters & View
  const [viewMode, setViewMode] = useState('grid');
  const [selectedCategory, setSelectedCategory] = useState('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [sectionFilter, setSectionFilter] = useState('ALL');
  
  // Debounce search query
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(searchQuery);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  // Create Panel State
  const [showCreatePanel, setShowCreatePanel] = useState(false);
  const [creating, setCreating] = useState(false);
  const [users, setUsers] = useState([]);
  // Default Commission Setup state (Create mode)
  const [clientUsers, setClientUsers] = useState([]);
  const [defaultAssignedUsers, setDefaultAssignedUsers] = useState([]);
  const [defaultCostBreakdown, setDefaultCostBreakdown] = useState({ expenses: 0, tax: 0, other: 0 });
  const [formData, setFormData] = useState({
    title: '',
    description: '',
    // Two independent denominations: Base Price (INR) -> upiPrice,
    // Offer Price (Credits) -> offerPrice. Never converted between each other.
    basePrice: '',
    offerPrice: '',
    categoryId: '',
    progressTarget: 100,
    quantity: '',
    deliveryDuration: '',
    planIncludedText: '',
    planExcludedText: '',
    planRevisions: '',
    allowAssignedMilestoneEdit: false,
    showQuantityToClient: true,
    showCreditsToClient: true,
    isActivePlan: true,
    publicNotes: '',
    planMedia: [],
    isFeatured: false,
    isPopular: false,
    isNew: false,
    visibility: 'PUBLIC',
    allowedClients: [],
    requireClientContent: false,
    requireLink: false,
    requireCustomInput: false,
    customInputLabel: '',
    customInputPlaceholder: ''
  });

  // Premium gradient backgrounds for fallback cards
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

  const fetchData = useCallback(async () => {
    try {
      const [plansRes, categoriesRes, usersRes, clientUsersRes] = await Promise.all([
        api.get('/admin/plans'),
        api.get('/admin/categories').catch(() => ({ data: { categories: [] } })),
        api.get('/admin/users').catch(() => ({ data: { users: [] } })),
        api.get('/admin/assignable-clients').catch(() => ({ data: { users: [] } }))
      ]);
      setPlans(plansRes.data.plans || []);
      setCategories(categoriesRes.data.categories || []);
      setUsers(usersRes.data.users || []);
      setClientUsers(clientUsersRes.data.users || []);
      setError(null);
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to load plans');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  const handleInputChange = (field, value) => {
    setFormData(prev => ({ ...prev, [field]: value }));
  };

  const handleAddMedia = () => {
    if (formData.planMedia.length >= 4) return;
    setFormData(prev => ({
      ...prev,
      planMedia: [...prev.planMedia, { type: 'image', url: '' }]
    }));
  };

  const handleMediaChange = (idx, field, value) => {
    const updated = [...formData.planMedia];
    updated[idx] = { ...updated[idx], [field]: value };
    setFormData(prev => ({ ...prev, planMedia: updated }));
  };

  const handleRemoveMedia = (idx) => {
    setFormData(prev => ({
      ...prev,
      planMedia: prev.planMedia.filter((_, i) => i !== idx)
    }));
  };

  const resetForm = () => {
    setFormData({
      title: '', description: '', basePrice: '', offerPrice: '',
      categoryId: '', progressTarget: 100, quantity: '', deliveryDuration: '', allowAssignedMilestoneEdit: false, showQuantityToClient: true,
      showCreditsToClient: true, isActivePlan: true, publicNotes: '', planMedia: [],
      planIncludedText: '', planExcludedText: '', planRevisions: '',
      isFeatured: false, isPopular: false, isNew: false, visibility: 'PUBLIC', allowedClients: [],
      requireClientContent: false,
      requireLink: false,
      requireCustomInput: false,
      customInputLabel: '',
      customInputPlaceholder: ''
    });
    setDefaultAssignedUsers([]);
    setDefaultCostBreakdown({ expenses: 0, tax: 0, other: 0 });
  };

  // Default Commission handlers
  const handleAddDefaultMember = () => setDefaultAssignedUsers(prev => [...prev, { userId: '', percentage: 0 }]);
  const handleRemoveDefaultMember = (idx) => setDefaultAssignedUsers(prev => prev.filter((_, i) => i !== idx));
  const handleDefaultMemberChange = (idx, field, value) => {
    setDefaultAssignedUsers(prev => prev.map((m, i) => i === idx ? { ...m, [field]: field === 'percentage' ? Number(value) || 0 : value } : m));
  };

  const handleCreatePlan = async () => {
    if (!formData.title.trim()) {
      setToast({ type: 'error', message: 'Title is required' });
      setTimeout(() => setToast(null), 3000);
      return;
    }
    if (!formData.basePrice || !(Number(formData.basePrice) >= 1)
      || Math.abs(Number(formData.basePrice) * 100 - Math.round(Number(formData.basePrice) * 100)) > 0.000001) {
      setToast({ type: 'error', message: 'Base Price (INR) is required: at least ₹1 with at most two decimals' });
      setTimeout(() => setToast(null), 3000);
      return;
    }
    if (!formData.offerPrice || !(Number(formData.offerPrice) > 0)) {
      setToast({ type: 'error', message: 'Offer Price (Credits) is required' });
      setTimeout(() => setToast(null), 3000);
      return;
    }
    if (formData.deliveryDuration !== '' && (!Number.isInteger(Number(formData.deliveryDuration)) || Number(formData.deliveryDuration) < 1)) {
      setToast({ type: 'error', message: 'Delivery Time must be a positive whole number of working days' });
      setTimeout(() => setToast(null), 3000);
      return;
    }
    if (formData.planRevisions !== '' && (!Number.isInteger(Number(formData.planRevisions)) || Number(formData.planRevisions) < 0)) {
      setToast({ type: 'error', message: 'Revisions must be a whole number of zero or more' });
      setTimeout(() => setToast(null), 3000);
      return;
    }

    setCreating(true);
    try {
      const cleanMedia = formData.planMedia.filter(m => m.url && m.url.trim());
      console.log('[PLAN CREATE] formData.planMedia:', JSON.stringify(formData.planMedia), '| cleanMedia:', JSON.stringify(cleanMedia));
      
      const payload = {
        isListedInPlans: true,
        title: formData.title.trim(),
        description: formData.description,
        // Offer Price is the Credits price; a newly created Plan also stores it
        // as creditCost so the credits checkout keeps working unchanged.
        creditCost: Number(formData.offerPrice),
        offerPrice: Number(formData.offerPrice),
        // Base Price is the INR price consumed by the UPI checkout only.
        upiPrice: Number(formData.basePrice),
        progressTarget: Number(formData.progressTarget) || 100,
        categoryId: formData.categoryId || null,
        quantity: formData.quantity ? Number(formData.quantity) : undefined,
        deliveryDuration: formData.deliveryDuration === '' ? null : Number(formData.deliveryDuration),
        planIncluded: parsePlanList(formData.planIncludedText),
        planExcluded: parsePlanList(formData.planExcludedText),
        planRevisions: formData.planRevisions === '' ? null : Number(formData.planRevisions),
        allowAssignedMilestoneEdit: formData.allowAssignedMilestoneEdit === true,
        showQuantityToClient: formData.showQuantityToClient,
        showCreditsToClient: formData.showCreditsToClient,
        isActivePlan: formData.isActivePlan,
        publicNotes: formData.publicNotes,
        planMedia: cleanMedia,
        isFeatured: formData.isFeatured,
        isPopular: formData.isPopular,
        isNew: formData.isNew,
        visibility: formData.visibility,
        allowedClients: formData.visibility === 'SELECTED' ? formData.allowedClients : [],
        requireClientContent: formData.requireClientContent,
        requireLink: formData.requireLink,
        requireCustomInput: formData.requireCustomInput,
        customInputLabel: formData.customInputLabel,
        customInputPlaceholder: formData.customInputPlaceholder,
        // Default Commission Setup
        defaultAssignedUsers: defaultAssignedUsers.filter(m => m.userId && m.percentage > 0),
        defaultCostBreakdown: defaultCostBreakdown
      };
      
      const response = await api.post('/admin/tasks/assign', payload);
      
      if (response.data.mode === 'PLAN') {
        setToast({ type: 'success', message: 'Inactive plan created. Open it to review and publish.' });
        setTimeout(() => setToast(null), 3000);
        setShowCreatePanel(false);
        resetForm();
        fetchData();
      }
    } catch (err) {
      setToast({ type: 'error', message: err.response?.data?.error || 'Failed to create plan' });
      setTimeout(() => setToast(null), 4000);
    } finally {
      setCreating(false);
    }
  };

  const handleToggleStatus = async (planId, currentStatus) => {
    try {
      await api.patch(`/admin/tasks/${planId}`, { isActivePlan: !currentStatus });
      setToast({ type: 'success', message: currentStatus ? 'Plan hidden. Clients can no longer see it.' : 'Plan published. Clients can see it now.' });
      setTimeout(() => setToast(null), 3000);
      fetchData();
    } catch (err) {
      setToast({ type: 'error', message: err.response?.data?.error || 'Failed to update plan' });
      setTimeout(() => setToast(null), 4000);
    }
  };

  // Filter plans with debounced search
  const filteredPlans = plans.filter(plan => {
    if (selectedCategory !== 'ALL' && plan.categoryId !== selectedCategory) return false;
    if (statusFilter === 'ACTIVE' && !plan.isActivePlan) return false;
    if (statusFilter === 'DRAFT' && plan.isActivePlan) return false;
    if (sectionFilter === 'FEATURED' && !plan.isFeatured) return false;
    if (sectionFilter === 'POPULAR' && !plan.isPopular) return false;
    if (sectionFilter === 'NEW' && !plan.isNew) return false;
    if (debouncedSearch && !plan.title.toLowerCase().includes(debouncedSearch.toLowerCase())) return false;
    return true;
  });

  // Skeleton Loader - Premium Style
  if (loading) {
    return (
      <div style={{ minHeight: '100vh', backgroundColor: '#f5f7fa', fontFamily: "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif" }}>
        <Header />
        <div style={{ display: 'flex', maxWidth: '1400px', margin: '0 auto' }}>
          <div style={{ width: '100px', backgroundColor: '#fff', borderRight: '1px solid #eef2f6', position: 'sticky', top: '60px', alignSelf: 'flex-start', padding: '16px 0' }}>
            {[1,2,3,4,5].map(i => (
              <div key={i} style={{ width: '68px', height: '90px', backgroundColor: '#f1f5f9', borderRadius: '16px', margin: '8px auto', animation: 'shimmer 1.5s infinite' }} />
            ))}
          </div>
          <div style={{ flex: 1, padding: '24px' }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: '20px' }}>
              {[1,2,3,4,5,6].map(i => (
                <div key={i} style={{ backgroundColor: '#fff', borderRadius: '18px', overflow: 'hidden' }}>
                  <div style={{ aspectRatio: '1/1', backgroundColor: '#f1f5f9', animation: 'shimmer 1.5s infinite' }} />
                  <div style={{ padding: '18px' }}>
                    <div style={{ width: '70%', height: '16px', backgroundColor: '#f1f5f9', borderRadius: '8px', marginBottom: '12px', animation: 'shimmer 1.5s infinite' }} />
                    <div style={{ width: '40%', height: '20px', backgroundColor: '#f1f5f9', borderRadius: '8px', animation: 'shimmer 1.5s infinite' }} />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
        <style>{`@keyframes shimmer { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }`}</style>
      </div>
    );
  }

  return (
    <div style={{ minHeight: '100vh', backgroundColor: '#f5f7fa', fontFamily: "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif", paddingBottom: '100px' }}>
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
      
      {/* Main Layout: Left Category Rail + Right Content */}
      <div className="plans-layout" style={{ display: 'flex', maxWidth: '1400px', margin: '0 auto' }}>
        
        {/* LEFT VERTICAL CATEGORY RAIL - Sticky Position */}
        <div className="category-rail" style={{ 
          width: '90px', minWidth: '90px', maxWidth: '90px',
          backgroundColor: '#ffffff', 
          borderRight: '1px solid #eef2f6',
          position: 'sticky', 
          top: '60px',
          alignSelf: 'flex-start',
          height: 'fit-content',
          maxHeight: 'calc(100vh - 80px)',
          overflowY: 'auto',
          paddingTop: '16px', 
          paddingBottom: '16px',
          scrollbarWidth: 'none', 
          msOverflowStyle: 'none',
          boxShadow: '4px 0 24px rgba(0,0,0,0.03)'
        }}>
          {/* All Category Tab */}
          <div
            onClick={() => setSelectedCategory('ALL')}
            style={{
              display: 'flex', flexDirection: 'column', alignItems: 'center',
              padding: '18px 12px', margin: '8px', borderRadius: '18px',
              cursor: 'pointer', transition: 'all 0.25s cubic-bezier(0.4, 0, 0.2, 1)',
              background: selectedCategory === 'ALL' ? 'linear-gradient(135deg, #f0f9ff 0%, #e0f2fe 100%)' : 'transparent',
              boxShadow: selectedCategory === 'ALL' ? '0 4px 16px rgba(59, 130, 246, 0.15), inset 0 0 0 2px rgba(59, 130, 246, 0.2)' : 'none'
            }}
          >
            <div style={{ 
              width: '56px', height: '56px', borderRadius: '18px',
              background: selectedCategory === 'ALL' ? 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)' : '#f1f5f9',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              marginBottom: '10px', transition: 'all 0.25s',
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
              fontSize: '10px', fontWeight: '700', marginTop: '4px',
              color: selectedCategory === 'ALL' ? '#3b82f6' : '#94a3b8',
              backgroundColor: selectedCategory === 'ALL' ? 'rgba(59, 130, 246, 0.1)' : 'rgba(0,0,0,0.04)',
              padding: '2px 8px', borderRadius: '10px'
            }}>{plans.length}</span>
          </div>
          
          {/* Dynamic Category Tabs - Filter out duplicate "All" */}
          {categories
            .filter(cat => cat.name && cat.name.toLowerCase() !== 'all')
            .map(cat => {
            const catId = cat.id || cat._id;
            const count = plans.filter(p => p.categoryId === catId).length;
            const isSelected = selectedCategory === catId;
            const themeColor = cat.color || '#6366f1';
            
            return (
              <div
                key={catId}
                onClick={() => setSelectedCategory(catId)}
                style={{
                  display: 'flex', flexDirection: 'column', alignItems: 'center',
                  padding: '18px 12px', margin: '8px', borderRadius: '18px',
                  cursor: 'pointer', transition: 'all 0.25s cubic-bezier(0.4, 0, 0.2, 1)',
                  backgroundColor: isSelected ? `${themeColor}12` : 'transparent',
                  boxShadow: isSelected ? `0 4px 16px ${themeColor}20, inset 0 0 0 2px ${themeColor}30` : 'none'
                }}
              >
                <div style={{ 
                  width: '56px', height: '56px', borderRadius: '18px',
                  backgroundColor: isSelected ? themeColor : '#f1f5f9',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  marginBottom: '10px', overflow: 'hidden', transition: 'all 0.25s',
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
          
          {/* Add Category Button */}
          <div
            onClick={() => navigate('/categories')}
            style={{
              display: 'flex', flexDirection: 'column', alignItems: 'center',
              padding: '16px 10px', margin: '16px 8px 6px', borderRadius: '16px',
              cursor: 'pointer', transition: 'all 0.25s',
              border: '2px dashed #cbd5e1'
            }}
          >
            <div style={{ 
              width: '52px', height: '52px', borderRadius: '16px',
              backgroundColor: '#f8fafc',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              marginBottom: '8px'
            }}>
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#94a3b8" strokeWidth="2">
                <path d="M12 5v14M5 12h14" strokeLinecap="round" />
              </svg>
            </div>
            <span style={{ fontSize: '10px', fontWeight: '600', color: '#94a3b8' }}>Manage</span>
          </div>
        </div>
        
        {/* RIGHT CONTENT AREA */}
        <div style={{ flex: 1, padding: '24px 20px', paddingBottom: '100px', minWidth: 0 }}>
          
          {/* Header */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '16px', marginBottom: '24px' }}>
            <div>
              <h1 style={{ fontSize: '26px', fontWeight: '700', color: '#0f172a', margin: 0, letterSpacing: '-0.025em' }}>Marketplace Plans</h1>
              <p style={{ fontSize: '14px', color: '#64748b', margin: '6px 0 0', fontWeight: '500' }}>
                {filteredPlans.length} of {plans.length} plans • {plans.filter(p => p.isActivePlan).length} live
              </p>
            </div>
            <button 
              onClick={() => setShowCreatePanel(true)} 
              style={{ 
                padding: '14px 24px', 
                background: 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)', 
                color: '#fff', fontSize: '14px', fontWeight: '600', borderRadius: '14px', border: 'none', cursor: 'pointer', 
                display: 'flex', alignItems: 'center', gap: '10px', 
                boxShadow: '0 6px 20px rgba(59,130,246,0.35)' 
              }}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <path d="M12 5v14M5 12h14" strokeLinecap="round" />
              </svg>
              Create Plan
            </button>
          </div>

          {/* Global Bookings ON/OFF master switch (independent of any plan's Daily Task Limit) */}
          <BookingMasterCard />

          {/* Search & Filters - Premium Style */}
          <div style={{ display: 'flex', gap: '12px', marginBottom: '24px', flexWrap: 'wrap', alignItems: 'center' }}>
            <div style={{ position: 'relative', flex: '1', minWidth: '200px', maxWidth: '400px' }}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#94a3b8" strokeWidth="2" style={{ position: 'absolute', left: '18px', top: '50%', transform: 'translateY(-50%)' }}>
                <circle cx="11" cy="11" r="8" />
                <path d="M21 21l-4.35-4.35" strokeLinecap="round" />
              </svg>
              <input 
                type="text" 
                placeholder="Search plans..." 
                value={searchQuery} 
                onChange={(e) => setSearchQuery(e.target.value)} 
                style={{ 
                  width: '100%', padding: '16px 18px 16px 52px', fontSize: '15px', 
                  border: '2px solid #e2e8f0', borderRadius: '16px', outline: 'none', backgroundColor: '#fff',
                  boxShadow: '0 4px 16px rgba(0,0,0,0.04)', transition: 'all 0.2s', fontWeight: '500'
                }}
                onFocus={(e) => { e.target.style.borderColor = '#3b82f6'; e.target.style.boxShadow = '0 4px 20px rgba(59, 130, 246, 0.15)'; }}
                onBlur={(e) => { e.target.style.borderColor = '#e2e8f0'; e.target.style.boxShadow = '0 4px 16px rgba(0,0,0,0.04)'; }}
              />
            </div>
            <select 
              value={statusFilter} 
              onChange={(e) => setStatusFilter(e.target.value)} 
              style={{ 
                padding: '14px 20px', fontSize: '14px', border: '2px solid #e2e8f0', borderRadius: '14px', 
                backgroundColor: '#fff', cursor: 'pointer', fontWeight: '600', color: '#475569',
                boxShadow: '0 2px 8px rgba(0,0,0,0.04)'
              }}
            >
              <option value="ALL">All Status</option>
              <option value="ACTIVE">Live Only</option>
              <option value="DRAFT">Drafts Only</option>
            </select>
            <select 
              value={sectionFilter} 
              onChange={(e) => setSectionFilter(e.target.value)} 
              style={{ 
                padding: '14px 20px', fontSize: '14px', border: '2px solid #e2e8f0', borderRadius: '14px', 
                backgroundColor: '#fff', cursor: 'pointer', fontWeight: '600', color: '#475569',
                boxShadow: '0 2px 8px rgba(0,0,0,0.04)'
              }}
            >
              <option value="ALL">All Sections</option>
              <option value="FEATURED">Featured</option>
              <option value="POPULAR">Popular</option>
              <option value="NEW">New</option>
            </select>
            <div style={{ display: 'flex', gap: '4px', backgroundColor: '#fff', borderRadius: '14px', padding: '5px', marginLeft: 'auto', boxShadow: '0 2px 12px rgba(0,0,0,0.08)', border: '1px solid #e2e8f0' }}>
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

          {/* Error */}
          {error && (
            <div style={{ padding: '16px 20px', backgroundColor: '#fef2f2', borderRadius: '14px', marginBottom: '24px', border: '1px solid #fecaca' }}>
              <p style={{ margin: 0, color: '#dc2626', fontSize: '14px', fontWeight: '500' }}>{error}</p>
            </div>
          )}

          {/* Empty State */}
          {filteredPlans.length === 0 ? (
            <div style={{ backgroundColor: '#fff', borderRadius: '24px', padding: '60px 24px', textAlign: 'center', boxShadow: '0 2px 20px rgba(0,0,0,0.06)' }}>
              <div style={{ width: '80px', height: '80px', borderRadius: '20px', background: 'linear-gradient(135deg, #f0f9ff 0%, #e0f2fe 100%)', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 20px' }}>
                <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="#3b82f6" strokeWidth="1.5">
                  <rect x="3" y="3" width="18" height="18" rx="2" />
                  <path d="M3 9h18M9 21V9" />
                </svg>
              </div>
              <h3 style={{ fontSize: '20px', fontWeight: '600', color: '#0f172a', marginBottom: '10px' }}>No plans found</h3>
              <p style={{ fontSize: '15px', color: '#64748b', marginBottom: '24px' }}>
                {searchQuery || selectedCategory !== 'ALL' || statusFilter !== 'ALL' ? 'Try adjusting your filters' : 'Create your first marketplace plan'}
              </p>
              <button onClick={() => setShowCreatePanel(true)} style={{ padding: '14px 28px', background: 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)', color: '#fff', fontSize: '14px', fontWeight: '600', borderRadius: '14px', border: 'none', cursor: 'pointer', boxShadow: '0 4px 14px rgba(59,130,246,0.35)' }}>
                Create Plan
              </button>
            </div>
          ) : (
            /* Plans Grid - Premium Style (matches Client) */
            <div className="plans-grid" style={{ 
              display: viewMode === 'grid' ? 'grid' : 'flex', 
              gridTemplateColumns: viewMode === 'grid' ? 'repeat(2, 1fr)' : undefined, 
              flexDirection: viewMode === 'list' ? 'column' : undefined, 
              gap: '20px' 
            }}>
              {filteredPlans.map((plan, planIndex) => {
                const mediaArray = Array.isArray(plan.planMedia) ? plan.planMedia : [];
                const firstMedia = mediaArray[0];
                const isVideo = firstMedia?.type === 'video';
                // Use thumbnail for videos, direct URL for images
                const displayUrl = firstMedia ? getMediaDisplayUrl(firstMedia) : (plan.featureImage || null);
                const category = categories.find(c => c.id === plan.categoryId);
                const fallbackGradient = premiumGradients[planIndex % premiumGradients.length];
                const categoryColor = category?.color || '#6366f1';
                
                return (
                  <div 
                    key={plan.id} 
                    style={{ 
                      backgroundColor: '#fff', borderRadius: '18px', overflow: 'hidden', 
                      boxShadow: '0 2px 20px rgba(0,0,0,0.06)', 
                      display: viewMode === 'list' ? 'flex' : 'block', 
                      opacity: plan.isActivePlan ? 1 : 0.85,
                      transition: 'all 0.3s cubic-bezier(0.4, 0, 0.2, 1)',
                      border: '1px solid rgba(0,0,0,0.04)'
                    }}
                    onMouseEnter={(e) => { 
                      e.currentTarget.style.transform = 'translateY(-6px)';
                      e.currentTarget.style.boxShadow = '0 20px 40px rgba(0,0,0,0.12)';
                    }}
                    onMouseLeave={(e) => { 
                      e.currentTarget.style.transform = 'translateY(0)';
                      e.currentTarget.style.boxShadow = '0 2px 20px rgba(0,0,0,0.06)';
                    }}
                  >
                    {/* Media Section - 1:1 Aspect Ratio */}
                    <div style={{ 
                      width: viewMode === 'list' ? '180px' : '100%', 
                      height: viewMode === 'list' ? '180px' : '120px',
                      background: displayUrl ? '#f1f5f9' : fallbackGradient,
                      overflow: 'hidden', position: 'relative', flexShrink: 0 
                    }}>
                      {displayUrl ? (
                        <>
                          <img 
                            src={displayUrl} 
                            alt={plan.title} 
                            style={{ width: '100%', height: '100%', objectFit: 'cover' }} 
                            loading="lazy" 
                            onError={(e) => { e.target.style.display = 'none'; e.target.nextSibling && (e.target.nextSibling.style.display = 'flex'); }}
                          />
                          {/* Fallback if image fails */}
                          <div style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', display: 'none', alignItems: 'center', justifyContent: 'center', background: fallbackGradient }}>
                            <span style={{ fontSize: '48px', opacity: 0.8 }}>{isVideo ? '🎬' : '📦'}</span>
                          </div>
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
                          alignItems: 'center', justifyContent: 'center', padding: '24px',
                          position: 'relative', overflow: 'hidden'
                        }}>
                          {/* Noise texture overlay */}
                          <div style={{ position: 'absolute', inset: 0, opacity: 0.08, backgroundImage: 'url("data:image/svg+xml,%3Csvg viewBox=%270 0 200 200%27 xmlns=%27http://www.w3.org/2000/svg%27%3E%3Cfilter id=%27noise%27%3E%3CfeTurbulence type=%27fractalNoise%27 baseFrequency=%270.8%27 stitchTiles=%27stitch%27/%3E%3C/filter%3E%3Crect width=%27100%25%27 height=%27100%25%27 filter=%27url(%23noise)%27/%3E%3C/svg%3E")', backgroundSize: 'cover' }} />
                          
                          {/* Category icon watermark */}
                          <div style={{ position: 'absolute', bottom: '-20px', right: '-20px', fontSize: '120px', opacity: 0.1, transform: 'rotate(-15deg)' }}>
                            {category?.icon || '📦'}
                          </div>
                          
                          {/* Title on fallback card */}
                          <h4 style={{ 
                            fontSize: viewMode === 'list' ? '14px' : '16px', fontWeight: '700', color: '#ffffff', 
                            textAlign: 'center', margin: 0, lineHeight: 1.3,
                            textShadow: '0 2px 8px rgba(0,0,0,0.3)',
                            display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden',
                            position: 'relative', zIndex: 2
                          }}>
                            {plan.title}
                          </h4>
                          
                          {/* Price badge on fallback */}
                          <div style={{ 
                            marginTop: '12px', padding: '8px 16px', backgroundColor: 'rgba(255,255,255,0.2)',
                            borderRadius: '20px', backdropFilter: 'blur(8px)', position: 'relative', zIndex: 2
                          }}>
                            <span style={{ fontSize: '16px', fontWeight: '700', color: '#ffffff' }}>
                              {plan.offerPrice || plan.creditCost} credits
                            </span>
                          </div>
                        </div>
                      )}
                      
                      {/* Media Count Badge */}
                      {mediaArray.length > 1 && (
                        <div style={{ position: 'absolute', top: '12px', left: '12px', backgroundColor: 'rgba(0,0,0,0.6)', color: '#fff', padding: '6px 12px', borderRadius: '20px', fontSize: '11px', fontWeight: '600', backdropFilter: 'blur(4px)' }}>
                          {mediaArray.length} media
                        </div>
                      )}
                      
                      {/* Status Badge */}
                      <div style={{ 
                        position: 'absolute', top: '12px', right: '12px', 
                        background: plan.isActivePlan ? 'linear-gradient(135deg, #10b981 0%, #059669 100%)' : 'linear-gradient(135deg, #64748b 0%, #475569 100%)', 
                        color: '#fff', padding: '6px 14px', borderRadius: '20px', 
                        fontSize: '10px', fontWeight: '700', textTransform: 'uppercase', letterSpacing: '0.05em',
                        boxShadow: '0 4px 12px rgba(0,0,0,0.2)'
                      }}>
                        {plan.isActivePlan ? 'LIVE' : 'DRAFT'}
                      </div>
                      
                      {/* Category Badge */}
                      {category && displayUrl && (
                        <div style={{ 
                          position: 'absolute', bottom: '12px', left: '12px', 
                          backgroundColor: 'rgba(255,255,255,0.95)', color: categoryColor, 
                          padding: '6px 12px', borderRadius: '20px', fontSize: '10px', fontWeight: '700',
                          display: 'flex', alignItems: 'center', gap: '5px',
                          boxShadow: '0 4px 12px rgba(0,0,0,0.15)', backdropFilter: 'blur(8px)'
                        }}>
                          {category.icon && <span style={{ fontSize: '12px' }}>{category.icon}</span>}
                          {category.name}
                        </div>
                      )}
                    </div>

                    {/* Content Section */}
                    <div style={{ padding: '14px', flex: 1 }}>
                      <h3 style={{ fontSize: '14px', fontWeight: '600', color: '#0f172a', margin: '0 0 8px', lineHeight: 1.35, letterSpacing: '-0.01em', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{plan.title}</h3>
                      
                      {/* Section Badges */}
                      {(plan.isFeatured || plan.isPopular || plan.isNew) && (
                        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginBottom: '10px' }}>
                          {plan.isFeatured && (
                            <span style={{ padding: '4px 10px', backgroundColor: '#dcfce7', color: '#166534', fontSize: '10px', fontWeight: '600', borderRadius: '8px' }}>Featured</span>
                          )}
                          {plan.isPopular && (
                            <span style={{ padding: '4px 10px', backgroundColor: '#fff7ed', color: '#c2410c', fontSize: '10px', fontWeight: '600', borderRadius: '8px' }}>Popular</span>
                          )}
                          {plan.isNew && (
                            <span style={{ padding: '4px 10px', backgroundColor: '#eff6ff', color: '#1d4ed8', fontSize: '10px', fontWeight: '600', borderRadius: '8px' }}>New</span>
                          )}
                        </div>
                      )}
                      
                      {plan.description && viewMode === 'list' && (
                        <div 
                          style={{ fontSize: '13px', color: '#64748b', margin: '0 0 12px', lineHeight: 1.55, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}
                          dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(plan.description) }}
                        />
                      )}
                      
                      {/* Prices — two independent options, each in its own unit.
                          No strike-through or cross-denomination discount is shown. */}
                      <div style={{ marginBottom: '14px', display: 'flex', flexDirection: 'column', gap: '2px' }}>
                        <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '10px' }}>
                          <span style={{ fontSize: '11px', fontWeight: '600', color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.04em' }}>Credits</span>
                          <span style={{ fontSize: '17px', fontWeight: '700', color: '#0f172a', letterSpacing: '-0.02em' }}>
                            {(plan.offerPrice ?? plan.creditCost ?? 0).toLocaleString('en-IN')} credits
                          </span>
                        </div>
                        {typeof plan.upiPrice === 'number' && plan.upiPrice >= 1 && (
                          <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '10px' }}>
                            <span style={{ fontSize: '11px', fontWeight: '600', color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.04em' }}>UPI</span>
                            <span style={{ fontSize: '15px', fontWeight: '700', color: '#334155' }}>
                              ₹{plan.upiPrice.toLocaleString('en-IN', { maximumFractionDigits: 2 })}
                            </span>
                          </div>
                        )}
                      </div>
                      
                      {/* Action Buttons - Admin Specific */}
                      <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                        <button 
                          onClick={() => navigate(`/plans/${plan.id}`)} 
                          style={{ flex: 1, padding: '12px 10px', backgroundColor: '#f1f5f9', color: '#475569', fontSize: '13px', fontWeight: '600', borderRadius: '12px', border: '1px solid #e2e8f0', cursor: 'pointer', transition: 'all 0.2s' }}
                        >
                          Edit
                        </button>
                        <button 
                          onClick={() => handleToggleStatus(plan.id, plan.isActivePlan)} 
                          style={{ 
                            flex: 1, padding: '12px 10px', 
                            backgroundColor: plan.isActivePlan ? '#fef2f2' : '#f0fdf4', 
                            color: plan.isActivePlan ? '#dc2626' : '#16a34a', 
                            fontSize: '13px', fontWeight: '600', borderRadius: '12px', border: 'none', cursor: 'pointer', transition: 'all 0.2s' 
                          }}
                        >
                          {plan.isActivePlan ? 'Hide' : 'Publish'}
                        </button>
                        <button 
                          onClick={() => navigate(`/plans/${plan.id}/preview`)} 
                          style={{ 
                            padding: '12px 14px', backgroundColor: '#eff6ff', color: '#2563eb', 
                            fontSize: '13px', fontWeight: '600', borderRadius: '12px', border: 'none', cursor: 'pointer', transition: 'all 0.2s' 
                          }} 
                          title="Preview as client"
                        >
                          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                            <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                            <circle cx="12" cy="12" r="3" />
                          </svg>
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Create Plan Panel */}
      {showCreatePanel && (
        <div 
          style={{ position: 'fixed', inset: 0, backgroundColor: 'rgba(0,0,0,0.5)', zIndex: 1000, display: 'flex', justifyContent: 'flex-end' }} 
          onClick={(e) => { if (e.target === e.currentTarget) setShowCreatePanel(false); }}
        >
          <div className="plans-create-panel" style={{ width: '100%', maxWidth: '520px', height: '100%', backgroundColor: '#fff', overflowY: 'auto', boxShadow: '-8px 0 40px rgba(0,0,0,0.15)' }}>
            {/* Panel Header */}
            <div style={{ position: 'sticky', top: 0, backgroundColor: '#fff', padding: '20px 24px', borderBottom: '1px solid #e2e8f0', display: 'flex', justifyContent: 'space-between', alignItems: 'center', zIndex: 10 }}>
              <h2 style={{ fontSize: '20px', fontWeight: '700', color: '#0f172a', margin: 0 }}>Create New Plan</h2>
              <button onClick={() => setShowCreatePanel(false)} style={{ width: '40px', height: '40px', borderRadius: '12px', backgroundColor: '#f1f5f9', border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#64748b" strokeWidth="2">
                  <path d="M18 6L6 18M6 6l12 12" strokeLinecap="round" />
                </svg>
              </button>
            </div>
            
            <div style={{ padding: '24px' }}>
              {/* Media Section - Using MediaUploader component */}
              <div style={{ marginBottom: '24px' }}>
                <label style={{ display: 'block', fontSize: '14px', fontWeight: '600', color: '#0f172a', marginBottom: '12px' }}>Media (max 4)</label>
                <MediaUploader
                  media={formData.planMedia}
                  onChange={(media) => handleInputChange('planMedia', media)}
                  maxItems={4}
                  allowVideo={true}
                />
              </div>

              {/* Title */}
              <div style={{ marginBottom: '20px' }}>
                <label style={{ display: 'block', fontSize: '14px', fontWeight: '600', color: '#0f172a', marginBottom: '8px' }}>Title *</label>
                <input type="text" value={formData.title} onChange={(e) => handleInputChange('title', e.target.value)} placeholder="Plan name" style={{ width: '100%', padding: '14px 16px', fontSize: '15px', border: '2px solid #e2e8f0', borderRadius: '12px', outline: 'none' }} />
              </div>

              {/* Description - Rich Text Editor */}
              <div style={{ marginBottom: '20px' }}>
                <label style={{ display: 'block', fontSize: '14px', fontWeight: '600', color: '#0f172a', marginBottom: '8px' }}>Description</label>
                <div className="quill-wrapper" style={{ borderRadius: '12px', overflow: 'hidden', border: '2px solid #e2e8f0' }}>
                  <ReactQuill
                    theme="snow"
                    value={formData.description}
                    onChange={(value) => handleInputChange('description', value)}
                    placeholder="What's included? Add headings, lists, and formatting..."
                    modules={{
                      toolbar: [
                        [{ 'header': [4, 5, false] }],
                        ['bold', 'italic', 'underline'],
                        [{ 'list': 'ordered' }, { 'list': 'bullet' }],
                        ['clean']
                      ]
                    }}
                    formats={['header', 'bold', 'italic', 'underline', 'list', 'bullet']}
                    style={{ backgroundColor: '#fff' }}
                  />
                </div>
              </div>

              {/* Category with link */}
              <div style={{ marginBottom: '20px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                  <label style={{ fontSize: '14px', fontWeight: '600', color: '#0f172a' }}>Category</label>
                  <button onClick={() => navigate('/categories')} style={{ fontSize: '12px', fontWeight: '600', color: '#3b82f6', background: 'none', border: 'none', cursor: 'pointer' }}>+ Create New</button>
                </div>
                <select value={formData.categoryId} onChange={(e) => handleInputChange('categoryId', e.target.value)} style={{ width: '100%', padding: '14px 16px', fontSize: '15px', border: '2px solid #e2e8f0', borderRadius: '12px', backgroundColor: '#fff', cursor: 'pointer' }}>
                  <option value="">Select category</option>
                  {categories.map(cat => (
                    <option key={cat.id} value={cat.id}>{cat.icon} {cat.name}</option>
                  ))}
                </select>
                {/* Category Preview */}
                {formData.categoryId && (() => {
                  const cat = categories.find(c => c.id === formData.categoryId);
                  return cat ? (
                    <div style={{ marginTop: '10px', padding: '12px', backgroundColor: '#f8fafc', borderRadius: '10px', display: 'flex', alignItems: 'center', gap: '12px' }}>
                      <div style={{ width: '40px', height: '40px', borderRadius: '10px', backgroundColor: cat.color || '#6366f1', display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }}>
                        {cat.image ? <img src={cat.image} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} /> : <span style={{ fontSize: '20px' }}>{cat.icon || '📦'}</span>}
                      </div>
                      <div>
                        <p style={{ margin: 0, fontSize: '14px', fontWeight: '600', color: '#0f172a' }}>{cat.name}</p>
                        <p style={{ margin: '2px 0 0', fontSize: '12px', color: '#64748b' }}>{cat.description || 'No description'}</p>
                      </div>
                    </div>
                  ) : null;
                })()}
              </div>

              {/* Pricing: two independent payment options, no conversion */}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '12px', marginBottom: '8px' }}>
                <div>
                  <label style={{ display: 'block', fontSize: '14px', fontWeight: '600', color: '#0f172a', marginBottom: '8px' }}>Base Price (INR) *</label>
                  <input type="number" min="1" step="0.01" value={formData.basePrice} onChange={(e) => handleInputChange('basePrice', e.target.value)} placeholder="e.g. 600" style={{ width: '100%', padding: '14px 16px', fontSize: '15px', border: '2px solid #e2e8f0', borderRadius: '12px', outline: 'none' }} />
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: '14px', fontWeight: '600', color: '#0f172a', marginBottom: '8px' }}>Offer Price (Credits) *</label>
                  <input type="number" min="1" step="1" value={formData.offerPrice} onChange={(e) => handleInputChange('offerPrice', e.target.value)} placeholder="e.g. 500" style={{ width: '100%', padding: '14px 16px', fontSize: '15px', border: '2px solid #e2e8f0', borderRadius: '12px', outline: 'none' }} />
                </div>
              </div>
              <p style={{ fontSize: '12px', color: '#94a3b8', margin: '0 0 20px', lineHeight: 1.5 }}>
                UPI Payment charges the Base Price in INR. Credits Payment deducts the Offer Price in Credits. These are independent options — no conversion, discount or savings is calculated between them.
              </p>

              {/* Target (Internal - hidden from client) */}
              <div style={{ marginBottom: '20px' }}>
                <label style={{ display: 'block', fontSize: '14px', fontWeight: '600', color: '#0f172a', marginBottom: '8px' }}>Target Goal (Internal)</label>
                <input type="number" value={formData.progressTarget} onChange={(e) => handleInputChange('progressTarget', e.target.value)} style={{ width: '100%', padding: '14px 16px', fontSize: '15px', border: '2px solid #e2e8f0', borderRadius: '12px', outline: 'none' }} />
                <p style={{ fontSize: '12px', color: '#94a3b8', margin: '6px 0 0' }}>Used internally for tracking. Not shown to clients.</p>
              </div>

              {/* WORKING-DAY DEADLINE SYSTEM: Delivery Time (working days) */}
              <div style={{ marginBottom: '20px' }}>
                <label style={{ display: 'block', fontSize: '14px', fontWeight: '600', color: '#0f172a', marginBottom: '8px' }}>Delivery Time</label>
                <div style={{ position: 'relative', width: '100%' }}>
                  <input
                    type="number"
                    inputMode="numeric"
                    min="1"
                    step="1"
                    value={formData.deliveryDuration}
                    onChange={(e) => {
                      const v = e.target.value;
                      if (v === '' || (Number.isInteger(Number(v)) && Number(v) >= 1)) {
                        handleInputChange('deliveryDuration', v);
                      }
                    }}
                    placeholder="e.g. 2"
                    style={{ width: '100%', boxSizing: 'border-box', minHeight: '48px', padding: '12px 130px 12px 16px', fontSize: '16px', border: '2px solid #e2e8f0', borderRadius: '12px', outline: 'none', backgroundColor: '#fff' }}
                  />
                  <span style={{ position: 'absolute', right: '14px', top: '50%', transform: 'translateY(-50%)', fontSize: '13px', fontWeight: '600', color: '#64748b', whiteSpace: 'nowrap', pointerEvents: 'none', userSelect: 'none' }}>Working Days</span>
                </div>
                <p style={{ fontSize: '12px', color: '#94a3b8', margin: '6px 0 0' }}>Deadlines for purchased tasks are auto-calculated using the office's configured working days (Mon–Fri by default; holidays always skipped), landing at 6:00 PM on the last working day. Leave empty for no automatic deadline.</p>
              </div>

              {/* PLAN CONTENT: client-facing Included / Excluded / Revisions */}
              <div style={{ marginBottom: '20px', padding: '18px', backgroundColor: '#f8fafc', borderRadius: '14px', border: '1px solid #e2e8f0' }}>
                <h4 style={{ fontSize: '15px', fontWeight: '700', color: '#0f172a', margin: '0 0 4px' }}>Plan Content & Revisions</h4>
                <p style={{ fontSize: '12px', color: '#64748b', margin: '0 0 16px', lineHeight: 1.5 }}>Shown on the client Plan View. Leave any field empty to hide that section — no default values are shown to clients.</p>

                <div style={{ display: 'grid', gap: '14px' }}>
                  <div>
                    <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#0f172a', marginBottom: '6px' }}>Included</label>
                    <textarea
                      value={formData.planIncludedText}
                      onChange={(e) => handleInputChange('planIncludedText', e.target.value)}
                      placeholder={'One item per line, e.g.\nDedicated account manager\nMonthly performance report'}
                      rows={4}
                      style={{ width: '100%', boxSizing: 'border-box', padding: '12px 14px', fontSize: '14px', border: '2px solid #e2e8f0', borderRadius: '12px', outline: 'none', resize: 'vertical', backgroundColor: '#fff' }}
                    />
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#0f172a', marginBottom: '6px' }}>Excluded</label>
                    <textarea
                      value={formData.planExcludedText}
                      onChange={(e) => handleInputChange('planExcludedText', e.target.value)}
                      placeholder={'One item per line, e.g.\nPaid ad spend\nThird-party tools'}
                      rows={4}
                      style={{ width: '100%', boxSizing: 'border-box', padding: '12px 14px', fontSize: '14px', border: '2px solid #e2e8f0', borderRadius: '12px', outline: 'none', resize: 'vertical', backgroundColor: '#fff' }}
                    />
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#0f172a', marginBottom: '6px' }}>Revisions</label>
                    <input
                      type="number"
                      min="0"
                      step="1"
                      inputMode="numeric"
                      value={formData.planRevisions}
                      onChange={(e) => {
                        const v = e.target.value;
                        if (v === '' || (Number.isInteger(Number(v)) && Number(v) >= 0)) {
                          handleInputChange('planRevisions', v);
                        }
                      }}
                      placeholder="e.g. 2"
                      style={{ width: '100%', boxSizing: 'border-box', padding: '12px 16px', fontSize: '15px', border: '2px solid #e2e8f0', borderRadius: '12px', outline: 'none', backgroundColor: '#fff' }}
                    />
                    <p style={{ fontSize: '12px', color: '#94a3b8', margin: '6px 0 0' }}>Number of revisions included in this plan. Leave empty to hide.</p>
                  </div>
                </div>
              </div>

              {/* Visibility Controls */}
              <div style={{ marginBottom: '20px' }}>
                <label style={{ display: 'block', fontSize: '14px', fontWeight: '600', color: '#0f172a', marginBottom: '8px' }}>Visibility</label>
                <select 
                  value={formData.visibility} 
                  onChange={(e) => handleInputChange('visibility', e.target.value)}
                  style={{ width: '100%', padding: '14px 16px', fontSize: '15px', border: '2px solid #e2e8f0', borderRadius: '12px', backgroundColor: '#fff', cursor: 'pointer', marginBottom: '12px' }}
                >
                  <option value="PUBLIC">Public (All Clients)</option>
                  <option value="SELECTED">Selected Clients</option>
                  <option value="HIDDEN">Hidden (Draft)</option>
                </select>
                
                {formData.visibility === 'SELECTED' && (
                  <div style={{ marginTop: '12px', padding: '16px', backgroundColor: '#f8fafc', borderRadius: '12px', border: '2px solid #e2e8f0' }}>
                    <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#0f172a', marginBottom: '10px' }}>Select Clients</label>
                    <div style={{ maxHeight: '200px', overflowY: 'auto' }}>
                      {users.filter(u => u.role === 'CLIENT').map(user => (
                        <label key={user.id} style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '8px', cursor: 'pointer', borderRadius: '8px', transition: 'background 0.15s' }}>
                          <input 
                            type="checkbox" 
                            checked={formData.allowedClients.includes(user.id)} 
                            onChange={(e) => {
                              if (e.target.checked) {
                                handleInputChange('allowedClients', [...formData.allowedClients, user.id]);
                              } else {
                                handleInputChange('allowedClients', formData.allowedClients.filter(id => id !== user.id));
                              }
                            }}
                            style={{ width: '18px', height: '18px', accentColor: '#3b82f6' }} 
                          />
                          <span style={{ fontSize: '14px', color: '#334155' }}>{user.name || user.identifier}</span>
                        </label>
                      ))}
                    </div>
                    {formData.allowedClients.length > 0 && (
                      <p style={{ fontSize: '12px', color: '#64748b', margin: '10px 0 0' }}>
                        {formData.allowedClients.length} client{formData.allowedClients.length > 1 ? 's' : ''} selected
                      </p>
                    )}
                  </div>
                )}
                
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '16px', marginTop: '12px' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '10px', cursor: 'pointer' }}>
                    <input type="checkbox" checked={formData.isActivePlan} onChange={(e) => handleInputChange('isActivePlan', e.target.checked)} style={{ width: '20px', height: '20px', accentColor: '#3b82f6' }} />
                    <span style={{ fontSize: '14px', fontWeight: '500', color: '#475569' }}>Publish immediately</span>
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '10px', cursor: 'pointer' }}>
                    <input type="checkbox" checked={formData.showCreditsToClient} onChange={(e) => handleInputChange('showCreditsToClient', e.target.checked)} style={{ width: '20px', height: '20px', accentColor: '#3b82f6' }} />
                    <span style={{ fontSize: '14px', fontWeight: '500', color: '#475569' }}>Show price to client</span>
                  </label>
                </div>
              </div>

              {/* Section Assignment */}
              <div style={{ marginBottom: '24px', padding: '16px', backgroundColor: '#f0f9ff', borderRadius: '14px', border: '2px solid #bae6fd' }}>
                <label style={{ display: 'block', fontSize: '13px', fontWeight: '700', color: '#0369a1', marginBottom: '12px' }}>Home Dashboard Sections</label>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', padding: '8px 14px', backgroundColor: formData.isFeatured ? '#dcfce7' : '#fff', borderRadius: '10px', border: formData.isFeatured ? '2px solid #22c55e' : '2px solid #e2e8f0' }}>
                    <input type="checkbox" checked={formData.isFeatured} onChange={(e) => handleInputChange('isFeatured', e.target.checked)} style={{ width: '16px', height: '16px', accentColor: '#22c55e' }} />
                    <span style={{ fontSize: '12px', fontWeight: '600', color: formData.isFeatured ? '#166534' : '#64748b' }}>Featured</span>
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', padding: '8px 14px', backgroundColor: formData.isPopular ? '#fff7ed' : '#fff', borderRadius: '10px', border: formData.isPopular ? '2px solid #f97316' : '2px solid #e2e8f0' }}>
                    <input type="checkbox" checked={formData.isPopular} onChange={(e) => handleInputChange('isPopular', e.target.checked)} style={{ width: '16px', height: '16px', accentColor: '#f97316' }} />
                    <span style={{ fontSize: '12px', fontWeight: '600', color: formData.isPopular ? '#c2410c' : '#64748b' }}>Popular</span>
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', padding: '8px 14px', backgroundColor: formData.isNew ? '#eff6ff' : '#fff', borderRadius: '10px', border: formData.isNew ? '2px solid #3b82f6' : '2px solid #e2e8f0' }}>
                    <input type="checkbox" checked={formData.isNew} onChange={(e) => handleInputChange('isNew', e.target.checked)} style={{ width: '16px', height: '16px', accentColor: '#3b82f6' }} />
                    <span style={{ fontSize: '12px', fontWeight: '600', color: formData.isNew ? '#1d4ed8' : '#64748b' }}>New</span>
                  </label>
                </div>
              </div>

              {/* Content Requirement Control */}
              <div style={{ marginBottom: '24px', padding: '16px', backgroundColor: formData.requireClientContent ? '#fef3c7' : '#f8fafc', borderRadius: '14px', border: formData.requireClientContent ? '2px solid #fbbf24' : '2px solid #e2e8f0', transition: 'all 0.2s' }}>
                <label style={{ display: 'flex', alignItems: 'flex-start', gap: '12px', cursor: 'pointer' }}>
                  <input 
                    type="checkbox" 
                    checked={formData.requireClientContent} 
                    onChange={(e) => handleInputChange('requireClientContent', e.target.checked)} 
                    style={{ width: '20px', height: '20px', accentColor: '#f59e0b', marginTop: '2px', flexShrink: 0 }} 
                  />
                  <div>
                    <span style={{ display: 'block', fontSize: '14px', fontWeight: '600', color: formData.requireClientContent ? '#92400e' : '#0f172a' }}>
                      Require Client Content Before Work
                    </span>
                    <span style={{ display: 'block', fontSize: '12px', color: formData.requireClientContent ? '#b45309' : '#64748b', marginTop: '4px', lineHeight: 1.4 }}>
                      Client must submit content (text, links, files) before admin starts the task. A reminder will be shown.
                    </span>
                  </div>
                </label>
              </div>

              {/* Client Input Requirements (Per-Quantity) */}
              <div style={{ marginBottom: '24px', padding: '16px', backgroundColor: (formData.requireLink || formData.requireCustomInput) ? '#eff6ff' : '#f8fafc', borderRadius: '14px', border: (formData.requireLink || formData.requireCustomInput) ? '2px solid #3b82f6' : '2px solid #e2e8f0', transition: 'all 0.2s' }}>
                <label style={{ display: 'flex', alignItems: 'flex-start', gap: '12px', cursor: 'pointer', marginBottom: '12px' }}>
                  <input 
                    type="checkbox" 
                    checked={formData.requireLink} 
                    onChange={(e) => handleInputChange('requireLink', e.target.checked)} 
                    style={{ width: '20px', height: '20px', accentColor: '#3b82f6', marginTop: '2px', flexShrink: 0 }} 
                  />
                  <div>
                    <span style={{ display: 'block', fontSize: '14px', fontWeight: '600', color: formData.requireLink ? '#1e40af' : '#0f172a' }}>
                      Require Link from Client
                    </span>
                    <span style={{ display: 'block', fontSize: '12px', color: formData.requireLink ? '#2563eb' : '#64748b', marginTop: '4px', lineHeight: 1.4 }}>
                      Client must enter a link for each quantity unit before placing order.
                    </span>
                  </div>
                </label>
                <label style={{ display: 'flex', alignItems: 'flex-start', gap: '12px', cursor: 'pointer' }}>
                  <input 
                    type="checkbox" 
                    checked={formData.requireCustomInput} 
                    onChange={(e) => handleInputChange('requireCustomInput', e.target.checked)} 
                    style={{ width: '20px', height: '20px', accentColor: '#3b82f6', marginTop: '2px', flexShrink: 0 }} 
                  />
                  <div>
                    <span style={{ display: 'block', fontSize: '14px', fontWeight: '600', color: formData.requireCustomInput ? '#1e40af' : '#0f172a' }}>
                      Require Custom Input
                    </span>
                    <span style={{ display: 'block', fontSize: '12px', color: formData.requireCustomInput ? '#2563eb' : '#64748b', marginTop: '4px', lineHeight: 1.4 }}>
                      Client must fill a custom field for each quantity unit.
                    </span>
                  </div>
                </label>
                {formData.requireCustomInput && (
                  <div style={{ marginTop: '16px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
                    <div>
                      <label style={{ fontSize: '12px', fontWeight: '600', color: '#64748b', marginBottom: '4px', display: 'block' }}>Custom Input Label</label>
                      <input type="text" value={formData.customInputLabel} onChange={(e) => handleInputChange('customInputLabel', e.target.value)} placeholder="Enter label (e.g. Instagram Username)" style={{ width: '100%', padding: '10px 12px', fontSize: '14px', border: '1px solid #e2e8f0', borderRadius: '8px', outline: 'none', boxSizing: 'border-box' }} />
                    </div>
                    <div>
                      <label style={{ fontSize: '12px', fontWeight: '600', color: '#64748b', marginBottom: '4px', display: 'block' }}>Custom Input Placeholder</label>
                      <input type="text" value={formData.customInputPlaceholder} onChange={(e) => handleInputChange('customInputPlaceholder', e.target.value)} placeholder="Enter placeholder text" style={{ width: '100%', padding: '10px 12px', fontSize: '14px', border: '1px solid #e2e8f0', borderRadius: '8px', outline: 'none', boxSizing: 'border-box' }} />
                    </div>
                  </div>
                )}
              </div>

              {/* DEFAULT COMMISSION SETUP */}
              <div style={{ backgroundColor: '#fffbeb', borderRadius: '16px', padding: '18px', marginBottom: '24px', border: '1px solid #fde68a' }}>
                <h4 style={{ fontSize: '13px', fontWeight: '700', color: '#475569', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: '6px' }}>💰 Default Commission Setup</h4>
                <p style={{ fontSize: '11px', color: '#94a3b8', marginBottom: '14px' }}>These defaults auto-apply to tasks created from this plan.</p>

                <label style={{ display: 'flex', alignItems: 'flex-start', gap: '9px', padding: '10px', marginBottom: '14px', backgroundColor: '#fff', borderRadius: '10px', border: '1px solid #fde68a', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={formData.allowAssignedMilestoneEdit === true}
                    onChange={(e) => handleInputChange('allowAssignedMilestoneEdit', e.target.checked)}
                    style={{ width: '17px', height: '17px', marginTop: '1px', accentColor: '#6366f1', flexShrink: 0 }}
                  />
                  <span>
                    <span style={{ display: 'block', fontSize: '12px', fontWeight: '700', color: '#475569' }}>Allow assigned user to change milestones</span>
                    <span style={{ display: 'block', fontSize: '11px', color: '#64748b', marginTop: '2px', lineHeight: 1.4 }}>New tasks created from this plan will allow the assigned user to change milestones. Individual tasks can still be overridden by admin.</span>
                  </span>
                </label>

                <label style={{ display: 'block', fontSize: '12px', fontWeight: '600', color: '#475569', marginBottom: '10px' }}>Default Team Members</label>
                {defaultAssignedUsers.map((member, idx) => {
                  const defaultAssignedUserIds = defaultAssignedUsers.map(m => m.userId).filter(Boolean);
                  return (
                    <div key={idx} style={{ display: 'flex', gap: '8px', marginBottom: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                      <select
                        value={member.userId}
                        onChange={(e) => handleDefaultMemberChange(idx, 'userId', e.target.value)}
                        style={{ flex: '1 1 60%', minWidth: '0', padding: '10px 12px', fontSize: '13px', border: '2px solid #e2e8f0', borderRadius: '8px', backgroundColor: '#fff', boxSizing: 'border-box' }}
                      >
                        <option value="">Select user...</option>
                        {clientUsers.filter(u => !defaultAssignedUserIds.includes(u.id) || u.id === member.userId).map(u => (
                          <option key={u.id} value={u.id}>{u.name || u.identifier}</option>
                        ))}
                      </select>
                      <input
                        type="number"
                        value={member.percentage}
                        onChange={(e) => handleDefaultMemberChange(idx, 'percentage', e.target.value)}
                        placeholder="%"
                        min="0" max="100"
                        style={{ flex: '0 0 70px', padding: '10px 8px', fontSize: '13px', border: '2px solid #e2e8f0', borderRadius: '8px', textAlign: 'center', boxSizing: 'border-box' }}
                      />
                      <button onClick={() => handleRemoveDefaultMember(idx)} style={{ flex: '0 0 32px', height: '38px', background: '#fee2e2', border: 'none', borderRadius: '8px', color: '#dc2626', fontWeight: '700', cursor: 'pointer', fontSize: '16px' }}>×</button>
                    </div>
                  );
                })}
                {(() => { const total = defaultAssignedUsers.reduce((s, m) => s + (Number(m.percentage) || 0), 0); return defaultAssignedUsers.length > 0 ? <div style={{ marginBottom: '10px', fontSize: '12px', fontWeight: '600', color: total > 100 ? '#dc2626' : '#16a34a' }}>Total: {total}%</div> : null; })()}
                <button onClick={handleAddDefaultMember} style={{ padding: '8px 14px', fontSize: '12px', fontWeight: '600', background: '#f0f9ff', color: '#3b82f6', border: '1px solid #bfdbfe', borderRadius: '8px', cursor: 'pointer' }}>+ Add Member</button>

                <label style={{ display: 'block', fontSize: '12px', fontWeight: '600', color: '#475569', marginBottom: '10px', marginTop: '16px' }}>Default Cost Breakdown</label>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  {['expenses', 'tax', 'other'].map(field => (
                    <div key={field} style={{ flex: '1 1 30%', minWidth: '80px' }}>
                      <label style={{ fontSize: '11px', color: '#94a3b8', textTransform: 'capitalize' }}>{field}</label>
                      <input type="number" value={defaultCostBreakdown[field]} onChange={(e) => setDefaultCostBreakdown(prev => ({ ...prev, [field]: Number(e.target.value) || 0 }))} min="0" style={{ width: '100%', padding: '8px', fontSize: '13px', border: '1px solid #e2e8f0', borderRadius: '8px', boxSizing: 'border-box' }} />
                    </div>
                  ))}
                </div>
              </div>

              {/* Preview */}
              <div style={{ backgroundColor: '#f8fafc', borderRadius: '16px', padding: '18px', marginBottom: '24px' }}>
                <p style={{ fontSize: '12px', color: '#64748b', margin: '0 0 12px', fontWeight: '600', textTransform: 'uppercase', letterSpacing: '0.05em' }}>Payment Options Preview</p>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', fontSize: '13px', color: '#0f172a' }}>
                  <div>UPI Payment: ₹{formData.basePrice || 0}</div>
                  <div>Credits Payment: {formData.offerPrice || 0} Credits</div>
                </div>
              </div>

              {/* Submit */}
              <button 
                onClick={handleCreatePlan} 
                disabled={creating}
                style={{ 
                  width: '100%', padding: '16px',
                  background: creating ? '#94a3b8' : 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)',
                  color: '#fff', fontSize: '15px', fontWeight: '600', borderRadius: '14px', border: 'none',
                  cursor: creating ? 'not-allowed' : 'pointer',
                  boxShadow: creating ? 'none' : '0 6px 20px rgba(59,130,246,0.35)',
                  display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '10px'
                }}
              >
                {creating ? (
                  <>
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" style={{ animation: 'spin 1s linear infinite' }}>
                      <circle cx="12" cy="12" r="10" strokeOpacity="0.25" />
                      <path d="M12 2a10 10 0 0 1 10 10" strokeLinecap="round" />
                    </svg>
                    Creating...
                  </>
                ) : 'Create Plan'}
              </button>
            </div>
          </div>
        </div>
      )}

      <style>{`
        @keyframes shimmer { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }
        @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
        div::-webkit-scrollbar { display: none; }
        
        /* Quill Editor Styling */
        .quill-wrapper .ql-toolbar {
          border: none !important;
          border-bottom: 1px solid #e2e8f0 !important;
          background: #f8fafc !important;
          border-radius: 12px 12px 0 0 !important;
          padding: 10px 12px !important;
        }
        .quill-wrapper .ql-container {
          border: none !important;
          font-family: inherit !important;
          font-size: 15px !important;
        }
        .quill-wrapper .ql-editor {
          min-height: 120px !important;
          padding: 14px 16px !important;
        }
        .quill-wrapper .ql-editor.ql-blank::before {
          color: #94a3b8 !important;
          font-style: normal !important;
          left: 16px !important;
        }
        .quill-wrapper .ql-snow .ql-picker {
          font-size: 14px !important;
        }
        .quill-wrapper .ql-toolbar .ql-formats {
          margin-right: 12px !important;
        }
        /* RESPONSIVE: Mobile-first form styles */
        @media (max-width: 640px) {
          .plans-create-panel {
            max-width: 100% !important;
          }
          .plans-create-panel input,
          .plans-create-panel select {
            min-height: 44px;
            font-size: 16px !important;
          }
          .plans-media-grid {
            grid-template-columns: 1fr !important;
          }
        }
        
        /* Hide scrollbar on category rail */
        .category-rail::-webkit-scrollbar {
          display: none;
        }
        
        /* MOBILE RESPONSIVE - Category Rail */
        @media (max-width: 768px) {
          .plans-layout {
            flex-direction: column !important;
          }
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
            padding: 16px !important;
            display: flex !important;
            flex-direction: row !important;
            gap: 10px !important;
            overflow-x: auto !important;
            overflow-y: hidden !important;
            -webkit-overflow-scrolling: touch !important;
            box-shadow: 0 2px 12px rgba(0,0,0,0.06) !important;
          }
          .category-rail > div {
            flex-shrink: 0 !important;
            margin: 0 !important;
            padding: 12px 10px !important;
            min-width: 75px !important;
          }
          .plans-grid {
            grid-template-columns: 1fr !important;
            gap: 14px !important;
          }
        }
      `}</style>
    </div>
  );
};

export default Plans;