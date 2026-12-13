import React, { useState, useEffect, useCallback } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import Header from '../components/Header';
import api from '../services/api';
import PublicationPanel from '../components/PublicationPanel';
import PlanBookingPanel from '../components/PlanBookingPanel';
import ReactQuill from 'react-quill';
import 'react-quill/dist/quill.snow.css';
import MediaFrame, { planMediaFit, PLAN_MEDIA_HINT, PLAN_MEDIA_BACKGROUND } from '../components/MediaFrame';

// Plan content lists are edited as one item per line; blank lines are ignored.
const parsePlanList = (value) => String(value || '')
  .split('\n')
  .map(item => item.trim())
  .filter(Boolean)
  .slice(0, 30);

// Shared editor primitives: one visual language for every section of the form.
const fieldLabelStyle = { display: 'block', fontSize: '14px', fontWeight: '600', color: '#0f172a', marginBottom: '6px' };
const fieldHelpStyle = { fontSize: '12px', color: '#94a3b8', margin: '6px 0 0', lineHeight: 1.5 };
const fieldInputStyle = { width: '100%', boxSizing: 'border-box', padding: '13px 15px', fontSize: '16px', border: '2px solid #e2e8f0', borderRadius: '12px', outline: 'none', backgroundColor: '#fff' };

const GroupHeading = ({ title, description, badge, divider = true }) => (
  <div style={{ marginTop: divider ? '8px' : 0, paddingTop: divider ? '22px' : 0, borderTop: divider ? '1px solid #eef2f7' : 'none', marginBottom: '18px' }}>
    <h3 style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px', fontSize: '16px', fontWeight: '800', color: '#1a1a2e', margin: 0 }}>
      {title}
      {badge && <span style={{ fontSize: '11px', fontWeight: '700', color: '#92400e', backgroundColor: '#fef3c7', border: '1px solid #fcd34d', borderRadius: '999px', padding: '2px 8px' }}>{badge}</span>}
    </h3>
    {description && <p style={{ fontSize: '12.5px', color: '#64748b', margin: '6px 0 0', lineHeight: 1.55 }}>{description}</p>}
  </div>
);

const Field = ({ label, help, children }) => (
  <div style={{ minWidth: 0 }}>
    <label style={fieldLabelStyle}>{label}</label>
    {children}
    {help && <p style={fieldHelpStyle}>{help}</p>}
  </div>
);

const PlanDetail = () => {
  const { planId } = useParams();
  const navigate = useNavigate();
  const [plan, setPlan] = useState(null);
  const [contentVersion, setContentVersion] = useState(null);
  const [categories, setCategories] = useState([]);
  const [users, setUsers] = useState([]); // For client selection
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [toast, setToast] = useState(null);
  const [hasChanges, setHasChanges] = useState(false);
  const [mediaChanged, setMediaChanged] = useState(false); // Track if media was intentionally modified
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteResult, setDeleteResult] = useState(null); // { action: 'archived'|'deleted', message: string }
  // Default Commission Setup state
  const [defaultAssignedUsers, setDefaultAssignedUsers] = useState([]); // kept for backward compat
  const [defaultCommissionRoles, setDefaultCommissionRoles] = useState([]);
  const [designationOptions, setDesignationOptions] = useState([]);
  const [defaultCostBreakdown, setDefaultCostBreakdown] = useState({ expenses: 0, tax: 0, other: 0 });
  const [adminUsers, setAdminUsers] = useState([]);
  const [clientUsers, setClientUsers] = useState([]);
  const [employees, setEmployees] = useState([]); // Employee records for Default Team

  const [formData, setFormData] = useState({
    title: '',
    description: '',
    // Exactly two pricing inputs: Base Price (INR) -> upiPrice and
    // Offer Price (Credits) -> offerPrice. creditCost/originalPrice are legacy
    // fields and are never shown or rewritten by this editor.
    offerPrice: '',
    commissionBaseAmount: '',
    categoryId: '',
    progressTarget: 100,
    milestones: [],
    quantity: '',
    showQuantityToClient: true,
    showCreditsToClient: true,
    isActivePlan: true,
    publicNotes: '',
    planMedia: [],
    countdownEndDate: '',
    // WORKING-DAY DEADLINE SYSTEM: plan Delivery Time (working days)
    deliveryDuration: '',
    // Client-facing commercial terms (published through the draft/review flow)
    upiPrice: '',
    estimatedResults: '',
    campaignDurationDays: '',
    serviceConditions: '',
    shortfallPolicy: '',
    allInclusive: '',
    planIncludedText: '',
    planExcludedText: '',
    planRevisions: '',
    // Default copied only to newly-created Tasks; existing Tasks stay unchanged.
    allowAssignedMilestoneEdit: false,
    // Section assignments
    isFeatured: false,
    isPopular: false,
    isNew: false,
    // Visibility
    visibility: 'PUBLIC',
    allowedClients: [],
    // Client Input Config
    requireLink: false,
    requireCustomInput: false,
    customInputLabel: '',
    customInputPlaceholder: ''
  });

  const fetchData = useCallback(async () => {
    try {
      const [planRes, categoriesRes, usersRes, adminUsersRes, clientUsersRes, designRes, employeesRes] = await Promise.all([
        api.get(`/admin/tasks/${planId}`),
        api.get('/admin/categories').catch(() => ({ data: { categories: [] } })),
        api.get('/admin/users').catch(() => ({ data: { users: [] } })),
        api.get('/admin/users?role=ADMIN,EMPLOYEE').catch(() => ({ data: { users: [] } })),
        api.get('/admin/assignable-clients').catch(() => ({ data: { users: [] } })),
        api.get('/admin/designation-options').catch(() => ({ data: { designations: [] } })),
        api.get('/admin/employees?linkedToUser=true').catch(() => ({ data: { employees: [] } })),
      ]);
      
      const review = await api.get(`/admin/publication/plan/${planId}`).catch(() => null);
      const planData = { ...planRes.data.task, ...(review?.data?.draft?.values || {}) };
      setContentVersion(review?.data?.version || null);
      
      // HARD GUARD: Must be a Plan, not a Task
      if (!planData.isListedInPlans || planData.status !== 'LISTED') {
        setError('This is not a Plan. Plans have status LISTED.');
        setLoading(false);
        return;
      }
      
      setPlan(planData);
      setCategories(categoriesRes.data.categories || []);
      setUsers(usersRes.data.users || []);
      setAdminUsers((adminUsersRes.data.users || []).filter(u => u.role !== 'CLIENT'));
      setClientUsers(clientUsersRes.data.users || []);
      setDesignationOptions(designRes.data.designations || []);
      setEmployees(employeesRes.data.employees || []);
      
      // Load default commission setup
      setDefaultAssignedUsers((planData.defaultAssignedUsers || []).map(m => ({ userId: m.userId?._id || m.userId || '', percentage: m.percentage || 0 })));
      setDefaultCommissionRoles((planData.defaultCommissionRoles || []).map(r => ({ role: r.role || '', employeeId: r.employeeId || '', percentage: r.percentage || 0 })));
      setDefaultCostBreakdown(planData.defaultCostBreakdown || { expenses: 0, tax: 0, other: 0 });
      
      // Extract allowedClients IDs from populated data
      const allowedClientIds = (planData.allowedClients || []).map(c => 
        typeof c === 'string' ? c : (c._id || c.id || c)
      );
      
      setFormData({
        title: planData.title || '',
        description: planData.description || '',
        offerPrice: planData.offerPrice ?? '',
        commissionBaseAmount: planData.commissionBaseAmount || '',
        categoryId: planData.categoryId || '',
        progressTarget: planData.progressTarget || 100,
        milestones: planData.milestones || [],
        quantity: planData.quantity || '',
        showQuantityToClient: planData.showQuantityToClient ?? true,
        showCreditsToClient: planData.showCreditsToClient ?? true,
        isActivePlan: planData.isActivePlan ?? true,
        publicNotes: planData.publicNotes || '',
        planMedia: planData.planMedia || [],
        countdownEndDate: planData.countdownEndDate ? planData.countdownEndDate.split('T')[0] : '',
        // WORKING-DAY DEADLINE SYSTEM: plan Delivery Time (working days)
        deliveryDuration: planData.deliveryDuration ?? '',
        upiPrice: planData.upiPrice ?? '',
        estimatedResults: planData.estimatedResults || '',
        campaignDurationDays: planData.campaignDurationDays ?? '',
        serviceConditions: planData.serviceConditions || '',
        shortfallPolicy: planData.shortfallPolicy || '',
        allInclusive: planData.allInclusive === true ? 'true' : planData.allInclusive === false ? 'false' : '',
        planIncludedText: (planData.planIncluded || []).join('\n'),
        planExcludedText: (planData.planExcluded || []).join('\n'),
        planRevisions: planData.planRevisions ?? '',
        // Default copied only to new Tasks created from this Plan.
        allowAssignedMilestoneEdit: planData.allowAssignedMilestoneEdit === true,
        // Section assignments
        isFeatured: planData.isFeatured ?? false,
        isPopular: planData.isPopular ?? false,
        isNew: planData.isNew ?? false,
        // Visibility
        visibility: planData.visibility || 'PUBLIC',
        allowedClients: allowedClientIds,
        // Client Input Config
        requireLink: planData.requireLink || false,
        requireCustomInput: planData.requireCustomInput || false,
        customInputLabel: planData.customInputLabel || '',
        customInputPlaceholder: planData.customInputPlaceholder || ''
      });
      
      setError(null);
    } catch (err) {
      console.error('Plan fetch error:', err);
      setError(err.response?.data?.error || 'Failed to load plan');
    } finally {
      setLoading(false);
    }
  }, [planId]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // Publishing clears the draft and advances updatedAt. Refresh only the version
  // token so the next save does not fail with a stale "Content changed" error,
  // without discarding edits the admin has already started typing.
  useEffect(() => {
    const refreshVersion = async () => {
      try {
        const review = await api.get(`/admin/publication/plan/${planId}`);
        setContentVersion(review.data.version || null);
      } catch {
        // Keep the previous token; the save path still guards with a clear error.
      }
    };
    window.addEventListener('content-published', refreshVersion);
    return () => window.removeEventListener('content-published', refreshVersion);
  }, [planId]);

  const handleInputChange = (field, value) => {
    setFormData(prev => ({ ...prev, [field]: value }));
    setHasChanges(true);
  };

  // Media handlers
  const handleAddMedia = () => {
    if (formData.planMedia.length >= 4) {
      setToast({ type: 'error', message: 'Maximum 4 media items allowed' });
      setTimeout(() => setToast(null), 3000);
      return;
    }
    setFormData(prev => ({
      ...prev,
      planMedia: [...prev.planMedia, { type: 'image', url: '' }]
    }));
    setHasChanges(true);
    setMediaChanged(true);
  };

  const handleMediaChange = (index, field, value) => {
    const updated = [...formData.planMedia];
    updated[index] = { ...updated[index], [field]: value };
    setFormData(prev => ({ ...prev, planMedia: updated }));
    setHasChanges(true);
    setMediaChanged(true);
  };

  const handleRemoveMedia = (index) => {
    setFormData(prev => ({
      ...prev,
      planMedia: prev.planMedia.filter((_, i) => i !== index)
    }));
    setHasChanges(true);
    setMediaChanged(true);
  };

  const handleImageUpload = async (index, file) => {
    if (!file) return;
    
    // Validate file type
    const allowedTypes = ['image/jpeg', 'image/png', 'image/webp'];
    if (!allowedTypes.includes(file.type)) {
      setToast({ type: 'error', message: 'Invalid file type. Only JPG, PNG, WebP allowed.' });
      setTimeout(() => setToast(null), 3000);
      return;
    }
    
    // Validate file size (5MB)
    if (file.size > 5 * 1024 * 1024) {
      setToast({ type: 'error', message: 'File too large. Maximum 5MB allowed.' });
      setTimeout(() => setToast(null), 3000);
      return;
    }
    
    try {
      const formData = new FormData();
      formData.append('image', file);
      
      const res = await api.post('/upload/plan-image', formData, {
        headers: { 'Content-Type': 'multipart/form-data' }
      });
      
      console.log('[PlanDetail] Upload response:', res.data);
      
      if (res.data.url) {
        // Prepend API base URL if the returned URL is relative
        const API_BASE_URL = import.meta.env.VITE_API_URL || 'https://api.goviralads.com';
        const fullImageUrl = res.data.url.startsWith('http') 
          ? res.data.url 
          : `${API_BASE_URL}${res.data.url}`;
        
        console.log('[PlanDetail] Full image URL:', fullImageUrl);
        
        handleMediaChange(index, 'url', fullImageUrl);
        setToast({ type: 'success', message: 'Image uploaded successfully' });
        setTimeout(() => setToast(null), 3000);
      }
    } catch (err) {
      console.error('Upload error:', err);
      setToast({ type: 'error', message: 'Upload failed: ' + (err.response?.data?.error || err.message) });
      setTimeout(() => setToast(null), 3000);
    }
  };

  // Handle optional Plan explainer video upload (MP4/WebM → Cloudinary video)
  const handleVideoUpload = async (index, file) => {
    if (!file) return;

    // Validate file type (server re-validates via MIME whitelist)
    const allowedTypes = ['video/mp4', 'video/webm'];
    if (!allowedTypes.includes(file.type)) {
      setToast({ type: 'error', message: 'Invalid file type. Only MP4 and WebM videos allowed.' });
      setTimeout(() => setToast(null), 3000);
      return;
    }

    // Validate file size (50MB — matches server limit)
    if (file.size > 50 * 1024 * 1024) {
      setToast({ type: 'error', message: 'Video too large. Maximum 50MB allowed.' });
      setTimeout(() => setToast(null), 3000);
      return;
    }

    try {
      const formData = new FormData();
      formData.append('video', file);

      // timeout: 0 — large uploads must not be cut by the default 30s axios timeout
      const res = await api.post('/upload/plan-video', formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
        timeout: 0
      });

      if (res.data.url) {
        const API_BASE_URL = import.meta.env.VITE_API_URL || 'https://api.goviralads.com';
        const fullVideoUrl = res.data.url.startsWith('http')
          ? res.data.url
          : `${API_BASE_URL}${res.data.url}`;

        handleMediaChange(index, 'url', fullVideoUrl);
        setToast({ type: 'success', message: 'Video uploaded successfully' });
        setTimeout(() => setToast(null), 3000);
      }
    } catch (err) {
      console.error('Video upload error:', err);
      setToast({ type: 'error', message: 'Video upload failed: ' + (err.response?.data?.error || err.message) });
      setTimeout(() => setToast(null), 3000);
    }
  };

  // Handle animated GIF upload (dedicated endpoint, 10MB cap)
  const handleGifUpload = async (index, file) => {
    if (!file) return;

    // Validate file type (server re-validates MIME + GIF magic bytes)
    if (file.type !== 'image/gif') {
      setToast({ type: 'error', message: 'Invalid file type. Only animated GIF files are allowed.' });
      setTimeout(() => setToast(null), 3000);
      return;
    }

    // Validate file size (10MB — matches server limit)
    if (file.size > 10 * 1024 * 1024) {
      setToast({ type: 'error', message: 'GIF too large. Maximum 10MB allowed.' });
      setTimeout(() => setToast(null), 3000);
      return;
    }

    try {
      const formData = new FormData();
      formData.append('gif', file);

      // timeout: 0 — GIF uploads must not be cut by the default 30s axios timeout
      const res = await api.post('/upload/plan-gif', formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
        timeout: 0
      });

      if (res.data.url) {
        const API_BASE_URL = import.meta.env.VITE_API_URL || 'https://api.goviralads.com';
        const fullGifUrl = res.data.url.startsWith('http')
          ? res.data.url
          : `${API_BASE_URL}${res.data.url}`;

        handleMediaChange(index, 'url', fullGifUrl);
        setToast({ type: 'success', message: 'GIF uploaded successfully' });
        setTimeout(() => setToast(null), 3000);
      }
    } catch (err) {
      console.error('GIF upload error:', err);
      setToast({ type: 'error', message: 'GIF upload failed: ' + (err.response?.data?.error || err.message) });
      setTimeout(() => setToast(null), 3000);
    }
  };

  // Default Commission Roles handlers (legacy - read only)
  const addCommissionRole = () => {
    setDefaultCommissionRoles(prev => [...prev, { role: '', employeeId: '', percentage: 0 }]);
    setHasChanges(true);
  };
  const removeCommissionRole = (idx) => {
    setDefaultCommissionRoles(prev => prev.filter((_, i) => i !== idx));
    setHasChanges(true);
  };
  const updateCommissionRole = (idx, field, value) => {
    setDefaultCommissionRoles(prev => prev.map((r, i) => i === idx ? { ...r, [field]: field === 'percentage' ? Math.max(0, Math.min(100, Number(value) || 0)) : value } : r));
    setHasChanges(true);
  };
  const commissionRolesTotal = defaultCommissionRoles.reduce((sum, r) => sum + (Number(r.percentage) || 0), 0);

  // Default Assigned Users handlers (direct CLIENT User selection - primary)
  const addDefaultMember = () => {
    setDefaultAssignedUsers(prev => [...prev, { userId: '', percentage: 0 }]);
    setHasChanges(true);
  };
  const removeDefaultMember = (idx) => {
    setDefaultAssignedUsers(prev => prev.filter((_, i) => i !== idx));
    setHasChanges(true);
  };
  const updateDefaultMember = (idx, field, value) => {
    setDefaultAssignedUsers(prev => prev.map((m, i) => i === idx ? { ...m, [field]: field === 'percentage' ? Math.max(0, Math.min(100, Number(value) || 0)) : value } : m));
    setHasChanges(true);
  };
  const defaultMembersTotal = defaultAssignedUsers.reduce((sum, m) => sum + (Number(m.percentage) || 0), 0);

  const handleSave = async () => {
    if (!formData.title.trim()) {
      setToast({ type: 'error', message: 'Title is required' });
      setTimeout(() => setToast(null), 3000);
      return;
    }
    if (formData.planRevisions !== '' && (!Number.isInteger(Number(formData.planRevisions)) || Number(formData.planRevisions) < 0)) {
      setToast({ type: 'error', message: 'Revisions must be a whole number of zero or more' });
      setTimeout(() => setToast(null), 3000);
      return;
    }
    if (formData.upiPrice !== '' && (!Number.isFinite(Number(formData.upiPrice)) || Number(formData.upiPrice) < 1
      || Math.abs(Number(formData.upiPrice) * 100 - Math.round(Number(formData.upiPrice) * 100)) > 0.000001)) {
      setToast({ type: 'error', message: 'Base Price (INR) must be at least ₹1 with at most two decimals' });
      setTimeout(() => setToast(null), 3000);
      return;
    }
    if (formData.offerPrice !== '' && (!Number.isFinite(Number(formData.offerPrice)) || Number(formData.offerPrice) <= 0)) {
      setToast({ type: 'error', message: 'Offer Price (Credits) must be a positive number' });
      setTimeout(() => setToast(null), 3000);
      return;
    }

    setSaving(true);
    try {
      // Build payload - only include fields that should be updated
      const payload = {
        _contentVersion: contentVersion,
        title: formData.title.trim(),
        description: formData.description,
        // Legacy creditCost and originalPrice are deliberately NOT sent: existing
        // plans keep their stored values and the empty-offer fallback keeps working.
        offerPrice: formData.offerPrice === '' ? null : Number(formData.offerPrice),
        commissionBaseAmount: formData.commissionBaseAmount ? Number(formData.commissionBaseAmount) : null,
        categoryId: formData.categoryId || null,
        progressTarget: Number(formData.progressTarget) || 100,
        milestones: formData.milestones,
        quantity: formData.quantity ? Number(formData.quantity) : undefined,
        showQuantityToClient: formData.showQuantityToClient,
        showCreditsToClient: formData.showCreditsToClient,
        isActivePlan: formData.isActivePlan,
        publicNotes: formData.publicNotes,
        countdownEndDate: formData.countdownEndDate || null,
        // WORKING-DAY DEADLINE SYSTEM: Delivery Time — positive whole working
        // days, or null to clear (backend validates and normalizes)
        deliveryDuration: formData.deliveryDuration === '' ? null : Number(formData.deliveryDuration),
        upiPrice: formData.upiPrice === '' ? null : Number(formData.upiPrice),
        estimatedResults: formData.estimatedResults,
        campaignDurationDays: formData.campaignDurationDays === '' ? null : Number(formData.campaignDurationDays),
        serviceConditions: formData.serviceConditions,
        shortfallPolicy: formData.shortfallPolicy,
        allInclusive: formData.allInclusive === '' ? null : formData.allInclusive === 'true',
        planIncluded: parsePlanList(formData.planIncludedText),
        planExcluded: parsePlanList(formData.planExcludedText),
        planRevisions: formData.planRevisions === '' ? null : Number(formData.planRevisions),
        // This is a Plan default only. Existing Task overrides are never edited.
        allowAssignedMilestoneEdit: formData.allowAssignedMilestoneEdit === true,
        // Section assignments
        isFeatured: formData.isFeatured,
        isPopular: formData.isPopular,
        isNew: formData.isNew,
        // Visibility
        visibility: formData.visibility,
        allowedClients: formData.visibility === 'SELECTED' ? formData.allowedClients : [],
        // Client Input Config
        requireLink: formData.requireLink ?? false,
        requireCustomInput: formData.requireCustomInput ?? false,
        customInputLabel: formData.customInputLabel || '',
        customInputPlaceholder: formData.customInputPlaceholder || '',
        // Default Commission Setup
        defaultCommissionRoles: defaultCommissionRoles.filter(r => r.role && r.role.trim() && r.percentage > 0),
        defaultAssignedUsers: defaultAssignedUsers.filter(u => u.userId && u.percentage > 0),
        defaultCostBreakdown: defaultCostBreakdown,
      };
      
      // Only include planMedia if it was intentionally modified
      if (mediaChanged) {
        const cleanMedia = formData.planMedia.filter(m => m.url && m.url.trim());
        payload.planMedia = cleanMedia;
      }
      
      await api.patch(`/admin/tasks/${planId}`, payload);
      
      window.dispatchEvent(new Event('content-draft-saved'));
      setToast({ type: 'success', message: 'Plan saved. Category and live status apply immediately; other public edits are saved as a draft to review and publish below.' });
      setTimeout(() => setToast(null), 3000);
      setHasChanges(false);
      setMediaChanged(false);
      fetchData();
    } catch (err) {
      console.error('Update error:', err);
      setToast({ type: 'error', message: err.response?.data?.error || 'Failed to update plan' });
      setTimeout(() => setToast(null), 4000);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    setDeleting(true);
    try {
      const response = await api.delete(`/admin/plans/${planId}`);
      const { action, message } = response.data;
      
      setDeleteResult({ action, message });
      
      // If deleted, redirect after showing message
      if (action === 'deleted') {
        setTimeout(() => {
          navigate('/plans');
        }, 2000);
      } else {
        // If archived, refresh data to show new status
        setShowDeleteModal(false);
        fetchData();
        setToast({ type: 'success', message });
        setTimeout(() => setToast(null), 4000);
      }
    } catch (err) {
      console.error('Delete error:', err);
      setToast({ type: 'error', message: err.response?.data?.error || 'Failed to delete plan' });
      setTimeout(() => setToast(null), 4000);
      setShowDeleteModal(false);
    } finally {
      setDeleting(false);
    }
  };

  const getVideoEmbedUrl = (url) => {
    if (!url) return null;
    const ytMatch = url.match(/(?:youtube\.com\/(?:[^\/]+\/.+\/|(?:v|e(?:mbed)?)\/|.*[?&]v=)|youtu\.be\/)([^"&?\/\s]{11})/);
    if (ytMatch) return `https://www.youtube.com/embed/${ytMatch[1]}`;
    const vimeoMatch = url.match(/vimeo\.com\/(?:.*\/)?(\d+)/);
    if (vimeoMatch) return `https://player.vimeo.com/video/${vimeoMatch[1]}`;
    return url;
  };

  if (loading) {
    return (
      <div style={{ minHeight: '100vh', backgroundColor: '#f8fafc' }}>
        <Header />
        <div style={{ maxWidth: '900px', margin: '0 auto', padding: '24px 20px' }}>
          <div style={{ display: 'flex', gap: '12px', marginBottom: '24px' }}>
            <div style={{ width: '80px', height: '40px', backgroundColor: '#e9ecef', borderRadius: '12px', animation: 'shimmer 1.5s infinite' }} />
          </div>
          <div style={{ backgroundColor: '#fff', borderRadius: '24px', padding: '32px', boxShadow: '0 4px 20px rgba(0,0,0,0.08)' }}>
            <div style={{ width: '100%', height: '200px', backgroundColor: '#e9ecef', borderRadius: '16px', marginBottom: '24px', animation: 'shimmer 1.5s infinite' }} />
            <div style={{ width: '60%', height: '24px', backgroundColor: '#e9ecef', borderRadius: '8px', marginBottom: '16px', animation: 'shimmer 1.5s infinite' }} />
            <div style={{ width: '100%', height: '100px', backgroundColor: '#e9ecef', borderRadius: '8px', animation: 'shimmer 1.5s infinite' }} />
          </div>
        </div>
        <style>{`@keyframes shimmer { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }`}</style>
      </div>
    );
  }

  if (error) {
    return (
      <div style={{ minHeight: '100vh', backgroundColor: '#f8fafc' }}>
        <Header />
        <div style={{ maxWidth: '600px', margin: '0 auto', padding: '64px 24px', textAlign: 'center' }}>
          <div style={{ width: '80px', height: '80px', borderRadius: '50%', backgroundColor: '#fef2f2', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 24px' }}>
            <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="#ef4444" strokeWidth="1.5">
              <circle cx="12" cy="12" r="10" />
              <path d="M12 8v4M12 16h.01" strokeLinecap="round" />
            </svg>
          </div>
          <h2 style={{ fontSize: '22px', fontWeight: '700', color: '#1a1a1a', marginBottom: '12px' }}>Error</h2>
          <p style={{ fontSize: '15px', color: '#666', marginBottom: '24px' }}>{error}</p>
          <button onClick={() => navigate('/plans')} style={{ padding: '12px 24px', backgroundColor: '#1a1a1a', color: '#fff', borderRadius: '12px', border: 'none', cursor: 'pointer', fontSize: '14px', fontWeight: '600' }}>
            Back to Plans
          </button>
        </div>
      </div>
    );
  }

  return (
    <div style={{ minHeight: '100vh', backgroundColor: '#f8fafc', paddingBottom: '100px' }}>
      <Header />
      <PublicationPanel kind="plan" id={planId} />
      
      {toast && (
        <div style={{ position: 'fixed', top: '80px', left: '50%', transform: 'translateX(-50%)', backgroundColor: toast.type === 'error' ? '#ef4444' : '#10b981', color: '#fff', padding: '12px 24px', borderRadius: '12px', fontSize: '14px', fontWeight: '600', boxShadow: '0 8px 24px rgba(0,0,0,0.15)', zIndex: 100 }}>
          {toast.message}
        </div>
      )}
      
      <div className="gva-plan-page" style={{ maxWidth: '900px', margin: '0 auto', padding: '24px 20px' }}>
        {/* Header */}
        <div className="gva-plan-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '24px' }}>
          <button onClick={() => navigate('/plans')} style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '12px 18px', backgroundColor: '#fff', border: 'none', borderRadius: '14px', fontSize: '14px', fontWeight: '600', color: '#495057', cursor: 'pointer', boxShadow: '0 2px 8px rgba(0,0,0,0.06)' }}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M19 12H5M12 19l-7-7 7-7" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            Back
          </button>
          
          <div style={{ display: 'flex', gap: '12px', alignItems: 'center' }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', padding: '8px 18px', backgroundColor: plan?.isActivePlan ? '#e8f5e9' : '#f8f9fa', color: plan?.isActivePlan ? '#2e7d32' : '#6c757d', borderRadius: '12px', fontSize: '13px', fontWeight: '700' }}>
              {plan?.isActivePlan ? 'LIVE' : 'DRAFT'}
            </span>
            <button 
              onClick={() => setShowDeleteModal(true)}
              style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '10px 16px', backgroundColor: '#fef2f2', color: '#dc2626', border: '1px solid #fecaca', borderRadius: '12px', fontSize: '13px', fontWeight: '600', cursor: 'pointer' }}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M3 6h18M8 6V4a2 2 0 012-2h4a2 2 0 012 2v2m3 0v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6h14" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              Delete
            </button>
          </div>
        </div>

        {/* Daily order capacity + manual open/closed control. Live operational
            state: saved separately from the public-content draft below. */}
        <PlanBookingPanel planId={planId} />

        {/* Form */}
        <div className="gva-plan-card" style={{ backgroundColor: '#fff', borderRadius: '24px', padding: '32px', boxShadow: '0 4px 20px rgba(0,0,0,0.08)' }}>
          {/* Media Gallery */}
          <div style={{ marginBottom: '28px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px', marginBottom: '8px' }}>
              <h3 style={{ fontSize: '16px', fontWeight: '800', color: '#1a1a2e', margin: 0 }}>Media gallery</h3>
              <button onClick={handleAddMedia} disabled={formData.planMedia.length >= 4} style={{ padding: '10px 18px', backgroundColor: formData.planMedia.length >= 4 ? '#e9ecef' : '#28a745', color: formData.planMedia.length >= 4 ? '#adb5bd' : '#fff', borderRadius: '10px', border: 'none', cursor: formData.planMedia.length >= 4 ? 'not-allowed' : 'pointer', fontSize: '13px', fontWeight: '600' }}>
                + Add Media
              </button>
            </div>
            <p style={{ fontSize: '11px', color: '#94a3b8', margin: '0 0 16px 0', lineHeight: 1.5 }}>
              Max 4 items. The first item is the plan cover. {PLAN_MEDIA_HINT} • Video: H.264 MP4 • 24–30 FPS • 60–90 sec • 15–30 MB • Max 50MB. GIF: animated, max 10MB. Keep an image too — it's used as the video poster/fallback.
            </p>
            
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))', gap: '16px' }}>
              {formData.planMedia.map((media, idx) => (
                <div key={idx} style={{ border: '2px solid #e9ecef', borderRadius: '16px', overflow: 'hidden' }}>
                  {/* Preview — same 16:9 frame clients see in the Plan List/View */}
                  <MediaFrame>
                    {media.url ? (
                      media.type === 'video' ? (
                        (() => {
                          const embedUrl = getVideoEmbedUrl(media.url);
                          if (embedUrl?.includes('embed') || embedUrl?.includes('player.vimeo')) {
                            return <iframe src={embedUrl} style={{ width: '100%', height: '100%', border: 'none' }} allowFullScreen />;
                          }
                          // Direct mp4/webm/Cloudinary video — inline muted preview (metadata only)
                          if (/\.(mp4|webm)(\?.*)?$/i.test(media.url || '') || /\/video\/upload\//.test(media.url || '')) {
                            return <video src={media.url} muted playsInline preload="metadata" style={planMediaFit} />;
                          }
                          return <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', backgroundColor: PLAN_MEDIA_BACKGROUND, color: '#64748b', fontSize: '24px' }}>🎬</div>;
                        })()
                      ) : (
                        <img src={media.url} alt={`Media ${idx + 1}`} style={planMediaFit} onError={(e) => { e.target.style.display = 'none'; }} />
                      )
                    ) : (
                      <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#cbd5e1' }}>
                        <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                          <rect x="3" y="3" width="18" height="18" rx="2" />
                          <circle cx="8.5" cy="8.5" r="1.5" />
                          <path d="M21 15l-5-5L5 21" />
                        </svg>
                      </div>
                    )}
                    <button onClick={() => handleRemoveMedia(idx)} style={{ position: 'absolute', top: '8px', right: '8px', width: '24px', height: '24px', borderRadius: '50%', backgroundColor: '#ef4444', color: '#fff', border: 'none', cursor: 'pointer', fontSize: '14px', fontWeight: '700' }}>×</button>
                  </MediaFrame>
                  
                  {/* Controls */}
                  <div style={{ padding: '12px' }}>
                    <select value={media.type} onChange={(e) => handleMediaChange(idx, 'type', e.target.value)} style={{ width: '100%', padding: '8px', fontSize: '13px', border: '1px solid #e2e8f0', borderRadius: '6px', marginBottom: '8px' }}>
                      <option value="image">Image</option>
                      <option value="video">Video</option>
                      <option value="gif">GIF</option>
                    </select>
                    {media.type === 'image' ? (
                      <>
                        <input 
                          type="file" 
                          accept="image/jpeg,image/png,image/webp" 
                          onChange={(e) => handleImageUpload(idx, e.target.files[0])} 
                          style={{ display: 'none' }} 
                          id={`file-upload-${idx}`}
                        />
                        <label 
                          htmlFor={`file-upload-${idx}`}
                          style={{ 
                            display: 'block', 
                            width: '100%', 
                            padding: '8px', 
                            fontSize: '13px', 
                            border: '1px solid #e2e8f0', 
                            borderRadius: '6px', 
                            textAlign: 'center', 
                            backgroundColor: '#f8fafc', 
                            cursor: 'pointer',
                            marginBottom: '0'
                          }}
                        >
                          {media.url ? '🔄 Replace' : '📤 Upload Image'}
                        </label>
                      </>
                    ) : media.type === 'gif' ? (
                      <>
                        <input 
                          type="file" 
                          accept="image/gif" 
                          onChange={(e) => { handleGifUpload(idx, e.target.files[0]); e.target.value = ''; }} 
                          style={{ display: 'none' }} 
                          id={`gif-upload-${idx}`}
                        />
                        <label 
                          htmlFor={`gif-upload-${idx}`}
                          style={{ 
                            display: 'block', 
                            width: '100%', 
                            padding: '8px', 
                            fontSize: '13px', 
                            border: '1px solid #e2e8f0', 
                            borderRadius: '6px', 
                            textAlign: 'center', 
                            backgroundColor: '#f8fafc', 
                            cursor: 'pointer',
                            marginBottom: '8px'
                          }}
                        >
                          {media.url ? '🔄 Replace GIF' : '🎞️ Upload GIF (animated)'}
                        </label>
                        <input type="text" placeholder="...or paste GIF URL" value={media.url} onChange={(e) => handleMediaChange(idx, 'url', e.target.value)} style={{ width: '100%', padding: '8px', fontSize: '13px', border: '1px solid #e2e8f0', borderRadius: '6px', boxSizing: 'border-box' }} />
                      </>
                    ) : (
                      <>
                        <input 
                          type="file" 
                          accept="video/mp4,video/webm" 
                          onChange={(e) => { handleVideoUpload(idx, e.target.files[0]); e.target.value = ''; }} 
                          style={{ display: 'none' }} 
                          id={`video-upload-${idx}`}
                        />
                        <label 
                          htmlFor={`video-upload-${idx}`}
                          style={{ 
                            display: 'block', 
                            width: '100%', 
                            padding: '8px', 
                            fontSize: '13px', 
                            border: '1px solid #e2e8f0', 
                            borderRadius: '6px', 
                            textAlign: 'center', 
                            backgroundColor: '#f8fafc', 
                            cursor: 'pointer',
                            marginBottom: '8px'
                          }}
                        >
                          {media.url ? '🔄 Replace Video' : '🎬 Upload Video (MP4/WebM)'}
                        </label>
                        <input type="text" placeholder="...or paste video URL" value={media.url} onChange={(e) => handleMediaChange(idx, 'url', e.target.value)} style={{ width: '100%', padding: '8px', fontSize: '13px', border: '1px solid #e2e8f0', borderRadius: '6px', boxSizing: 'border-box' }} />
                      </>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Title */}
          <GroupHeading
            title="Plan details"
            description="The name, category and description clients see on the Marketplace and plan page."
          />
          <div style={{ marginBottom: '20px' }}>
            <label style={fieldLabelStyle}>Plan title *</label>
            <input type="text" value={formData.title} onChange={(e) => handleInputChange('title', e.target.value)} placeholder="Plan title" style={{ width: '100%', padding: '14px 16px', fontSize: '15px', border: '2px solid #e9ecef', borderRadius: '14px', outline: 'none' }} />
          </div>

          {/* Description - Rich Text Editor */}
          <div style={{ marginBottom: '20px' }}>
            <label style={fieldLabelStyle}>Description</label>
            <div className="quill-wrapper" style={{ borderRadius: '14px', overflow: 'hidden', border: '2px solid #e9ecef' }}>
              <ReactQuill
                theme="snow"
                value={formData.description}
                onChange={(value) => handleInputChange('description', value)}
                placeholder="What's included in this plan? Add headings, lists, and formatting..."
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

          {/* Category */}
          <div style={{ marginBottom: '8px' }}>
            <label style={fieldLabelStyle}>Category</label>
            <select value={formData.categoryId} onChange={(e) => handleInputChange('categoryId', e.target.value)} style={{ width: '100%', padding: '14px 16px', fontSize: '15px', border: '2px solid #e9ecef', borderRadius: '14px', backgroundColor: '#fff', cursor: 'pointer' }}>
              <option value="">Select category</option>
              {categories.map(cat => (
                <option key={cat.id} value={cat.id}>{cat.icon} {cat.name}</option>
              ))}
            </select>
          </div>

          {/* Pricing & payment — two independent denominations */}
          <GroupHeading
            title="Pricing & payment"
            description="Base Price is charged in INR for UPI orders. Offer Price is deducted in Credits for credits orders. They are independent: nothing is converted, discounted or compared between them."
          />

          <div style={{ padding: '14px 16px', backgroundColor: '#eff6ff', border: '1px solid #bfdbfe', borderRadius: '12px', marginBottom: '18px' }}>
            <p style={{ fontSize: '12.5px', color: '#1e3a8a', margin: 0, lineHeight: 1.6 }}>
              <strong>Base Price (INR)</strong> — the UPI price. Leave empty to disable UPI checkout for this plan; the format is at least ₹1 with up to two decimals.
              <br /><strong>Offer Price (Credits)</strong> — the credits deducted at checkout. When empty, the plan's existing credit price is charged.
              {plan?.creditCost ? <><br /><strong>Existing credit price:</strong> {plan.creditCost} credits (unchanged by this editor).</> : null}
            </p>
          </div>

          <div className="gva-plan-grid gva-plan-grid--2" style={{ marginBottom: '16px' }}>
            <Field label="Base Price (INR)" help="Charged in rupees for UPI orders. Not converted from credits. Leave empty to disable UPI checkout.">
              <div style={{ position: 'relative' }}>
                <span style={{ position: 'absolute', left: '15px', top: '50%', transform: 'translateY(-50%)', fontSize: '15px', fontWeight: '700', color: '#64748b', pointerEvents: 'none' }}>₹</span>
                <input
                  type="number"
                  inputMode="decimal"
                  min="1"
                  step="0.01"
                  value={formData.upiPrice}
                  onChange={(e) => handleInputChange('upiPrice', e.target.value)}
                  placeholder="e.g. 600"
                  style={{ ...fieldInputStyle, paddingLeft: '36px' }}
                />
              </div>
            </Field>
            <Field label="Offer Price (Credits)" help="Deducted in credits at checkout. Not converted from rupees. Leave empty to use the existing credit price.">
              <input type="number" inputMode="numeric" min="1" step="1" value={formData.offerPrice} onChange={(e) => handleInputChange('offerPrice', e.target.value)} placeholder="e.g. 500" style={fieldInputStyle} />
            </Field>
          </div>

          <p style={{ ...fieldHelpStyle, marginBottom: '16px' }}>
            Minimum ₹1, up to 2 decimals for Base Price. Paying by UPI does not deduct credits. Pricing changes stay in draft until you publish.
          </p>

          {/* Campaign details — customer-facing estimate vs internal progress target */}
          <GroupHeading
            title="Campaign details"
            description="Estimated results are the customer-facing outcome range. Target goal is internal progress math. They serve different purposes and do not need to match."
          />

          <div className="gva-plan-grid gva-plan-grid--2" style={{ marginBottom: '16px' }}>
            <Field label="Estimated results" help="Outcome range clients should expect, e.g. “1,000–2,000 views”. It is an estimate, not a guarantee. Leave empty to hide it.">
              <input
                type="text"
                value={formData.estimatedResults}
                onChange={(e) => handleInputChange('estimatedResults', e.target.value)}
                placeholder="e.g. 1,000–2,000 views"
                style={fieldInputStyle}
              />
            </Field>
            <Field label="Campaign duration (days)" help="How long the campaign runs, in calendar days. Shown to clients next to the estimate.">
              <input
                type="number"
                inputMode="numeric"
                min="1"
                step="1"
                value={formData.campaignDurationDays}
                onChange={(e) => handleInputChange('campaignDurationDays', e.target.value)}
                placeholder="e.g. 30"
                style={fieldInputStyle}
              />
            </Field>
          </div>

          <div className="gva-plan-grid gva-plan-grid--2" style={{ marginBottom: '16px' }}>
            <Field label="Target goal *" help="Internal progress denominator: the number of units that equals 100% progress on purchased tasks. It is not shown on the plan page.">
              <input type="number" inputMode="numeric" value={formData.progressTarget} onChange={(e) => handleInputChange('progressTarget', e.target.value)} style={fieldInputStyle} />
            </Field>
            <Field label="Quantity" help="Units included in one purchase. Clients only see it when “Show quantity” is enabled under Marketplace listing.">
              <input type="number" inputMode="numeric" value={formData.quantity} onChange={(e) => handleInputChange('quantity', e.target.value)} placeholder="Optional" style={fieldInputStyle} />
            </Field>
          </div>

          {/* WORKING-DAY DEADLINE SYSTEM: Delivery Time (working days) */}
          <div style={{ marginBottom: '8px' }}>
            <Field label="Delivery time (working days)" help="Purchased task deadlines are auto-calculated from the office's working days (Mon–Fri by default; holidays are skipped), landing at 6:00 PM on the last working day. Leave empty for no automatic deadline.">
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
            </Field>
          </div>

          {/* Service terms — every field here is shown to clients */}
          <GroupHeading
            title="Service terms (client-facing)"
            description="These statements appear on the client plan page. Keep them factual; do not repeat guarantee warnings in several places."
          />

          <div style={{ display: 'grid', gap: '20px' }}>

            {/* PLAN CONTENT: client-facing Included / Excluded / Revisions */}
            <div style={{ gridColumn: '1 / -1', padding: '18px', backgroundColor: '#f8fafc', borderRadius: '14px', border: '1px solid #e2e8f0' }}>
              <h4 style={{ fontSize: '15px', fontWeight: '700', color: '#0f172a', margin: '0 0 4px' }}>What the client receives</h4>
              <p style={{ fontSize: '12px', color: '#64748b', margin: '0 0 16px', lineHeight: 1.5 }}>Included items, exclusions and the revision allowance, shown on the client plan page. Leave a field empty to hide that row.</p>

              <div style={{ display: 'grid', gap: '14px' }}>
                <div>
                  <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#0f172a', marginBottom: '6px' }}>Included (one item per line)</label>
                  <textarea
                    value={formData.planIncludedText}
                    onChange={(e) => handleInputChange('planIncludedText', e.target.value)}
                    placeholder={'One item per line, e.g.\nDedicated account manager\nMonthly performance report'}
                    rows={4}
                    style={{ width: '100%', boxSizing: 'border-box', padding: '12px 14px', fontSize: '14px', border: '2px solid #e2e8f0', borderRadius: '12px', outline: 'none', resize: 'vertical', backgroundColor: '#fff' }}
                  />
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#0f172a', marginBottom: '6px' }}>Excluded (one item per line)</label>
                  <textarea
                    value={formData.planExcludedText}
                    onChange={(e) => handleInputChange('planExcludedText', e.target.value)}
                    placeholder={'One item per line, e.g.\nPaid ad spend\nThird-party tools'}
                    rows={4}
                    style={{ width: '100%', boxSizing: 'border-box', padding: '12px 14px', fontSize: '14px', border: '2px solid #e2e8f0', borderRadius: '12px', outline: 'none', resize: 'vertical', backgroundColor: '#fff' }}
                  />
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#0f172a', marginBottom: '6px' }}>Revisions included</label>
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
                  <p style={{ fontSize: '12px', color: '#94a3b8', margin: '6px 0 0' }}>How many revision rounds are included. Leave empty to hide this row.</p>
                </div>
              </div>
            </div>

            {/* All-inclusive confirmation, conditions and shortfall policy */}
            <div style={{ padding: '18px', backgroundColor: '#fff', borderRadius: '14px', border: '1px solid #e2e8f0' }}>
              <h4 style={{ fontSize: '15px', fontWeight: '700', color: '#0f172a', margin: '0 0 4px' }}>Package, conditions and shortfalls</h4>
              <p style={{ fontSize: '12px', color: '#64748b', margin: '0 0 16px', lineHeight: 1.5 }}>Tell clients what the price covers, what is excluded, and what happens if the estimate is not met.</p>

              <div style={{ display: 'grid', gap: '16px' }}>
                <Field label="All-inclusive package" help="Yes means the plan price covers everything needed to run it. No means exclusions must be disclosed and agreed before purchase.">
                  <select value={formData.allInclusive} onChange={(e) => handleInputChange('allInclusive', e.target.value)} style={{ ...fieldInputStyle, cursor: 'pointer' }}>
                    <option value="">Not confirmed</option>
                    <option value="true">Yes — no additional promotion or recharge payment</option>
                    <option value="false">No — exclusions disclosed and agreed before purchase</option>
                  </select>
                </Field>
                <Field label="Service conditions and exclusions" help="What must hold for the estimate to apply, and what the plan does not cover. Required before publishing an active plan.">
                  <textarea
                    rows={3}
                    value={formData.serviceConditions}
                    onChange={(e) => handleInputChange('serviceConditions', e.target.value)}
                    placeholder="e.g. Estimate assumes the client's accounts stay accessible for the campaign duration."
                    style={{ width: '100%', boxSizing: 'border-box', padding: '12px 14px', fontSize: '14px', border: '2px solid #e2e8f0', borderRadius: '12px', outline: 'none', resize: 'vertical', backgroundColor: '#fff' }}
                  />
                </Field>
                <Field label="Shortfall policy" help="What Admin will do if the estimate is not reached. Required whenever an estimate is set.">
                  <textarea
                    rows={2}
                    value={formData.shortfallPolicy}
                    onChange={(e) => handleInputChange('shortfallPolicy', e.target.value)}
                    placeholder="Admin-reviewed extension / eligible credit adjustment"
                    style={{ width: '100%', boxSizing: 'border-box', padding: '12px 14px', fontSize: '14px', border: '2px solid #e2e8f0', borderRadius: '12px', outline: 'none', resize: 'vertical', backgroundColor: '#fff' }}
                  />
                </Field>
              </div>
            </div>

            <div>
              <GroupHeading
                title="Progress & milestones"
                description="Milestones are checkpoints clients see on purchased tasks. The target goal above is the number used to calculate progress."
              />
            </div>

            {/* Assigned-user milestone policy — a Plan default copied only to
                tasks created after this Plan is saved. */}
            <div style={{ gridColumn: '1 / -1', padding: '14px', backgroundColor: '#f8fafc', borderRadius: '12px', border: '1px solid #e2e8f0' }}>
              <label style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={formData.allowAssignedMilestoneEdit === true}
                  onChange={(e) => handleInputChange('allowAssignedMilestoneEdit', e.target.checked)}
                  style={{ width: '18px', height: '18px', marginTop: '1px', accentColor: '#6366f1', flexShrink: 0 }}
                />
                <span>
                  <span style={{ display: 'block', fontSize: '14px', fontWeight: '600', color: '#0f172a' }}>Allow assigned user to change milestones</span>
                  <span style={{ display: 'block', fontSize: '12px', color: '#64748b', marginTop: '3px', lineHeight: 1.4 }}>New tasks created from this plan will allow the assigned user to change milestones. Individual tasks can still be overridden by admin.</span>
                </span>
              </label>
            </div>

            {/* Milestones Editor — reused from TaskDetail.jsx */}
            <div style={{ gridColumn: '1 / -1' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '12px' }}>
                <label style={{ fontSize: '14px', fontWeight: '600', color: '#0f172a' }}>Milestones</label>
                <button
                  type="button"
                  onClick={() => {
                    const newMilestones = [...formData.milestones, { name: '', percentage: 0, color: '#6366f1' }];
                    handleInputChange('milestones', newMilestones);
                  }}
                  style={{ padding: '6px 12px', fontSize: '12px', fontWeight: '600', backgroundColor: '#eef2ff', color: '#6366f1', border: 'none', borderRadius: '8px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '4px' }}
                >
                  <span>+</span> Add Milestone
                </button>
              </div>

              {formData.milestones.length === 0 ? (
                <div style={{ padding: '24px', backgroundColor: '#f8fafc', borderRadius: '12px', textAlign: 'center', border: '2px dashed #e2e8f0' }}>
                  <p style={{ fontSize: '13px', color: '#94a3b8', margin: 0 }}>No milestones defined. Click "Add Milestone" to create progress checkpoints that will be inherited by tasks created from this plan.</p>
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  {[...formData.milestones]
                    .sort((a, b) => (a.percentage || 0) - (b.percentage || 0))
                    .map((milestone, idx) => {
                      const originalIdx = formData.milestones.findIndex(m => m === milestone);
                      return (
                        <div key={idx} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '10px', padding: '12px', backgroundColor: '#f8fafc', borderRadius: '10px', border: '1px solid #e2e8f0' }}>
                          {/* Color Picker */}
                          <input
                            type="color"
                            value={milestone.color || '#6366f1'}
                            onChange={(e) => {
                              const updated = [...formData.milestones];
                              updated[originalIdx] = { ...updated[originalIdx], color: e.target.value };
                              handleInputChange('milestones', updated);
                            }}
                            style={{ width: '32px', height: '32px', border: 'none', borderRadius: '6px', cursor: 'pointer', padding: 0 }}
                          />
                          {/* Name */}
                          <input
                            type="text"
                            value={milestone.name || ''}
                            placeholder="Milestone name"
                            onChange={(e) => {
                              const updated = [...formData.milestones];
                              updated[originalIdx] = { ...updated[originalIdx], name: e.target.value };
                              handleInputChange('milestones', updated);
                            }}
                            style={{ flex: 1, padding: '8px 12px', fontSize: '13px', border: '1px solid #e2e8f0', borderRadius: '8px', outline: 'none', backgroundColor: '#fff' }}
                          />
                          {/* Percentage */}
                          <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                            {(() => {
                              const otherPercentages = formData.milestones
                                .filter((_, i) => i !== originalIdx)
                                .map(m => m.percentage);
                              const isDuplicate = otherPercentages.includes(milestone.percentage);
                              return (
                                <>
                                  <input
                                    type="number"
                                    min="0"
                                    max="100"
                                    value={milestone.percentage || 0}
                                    onChange={(e) => {
                                      let val = Number(e.target.value);
                                      if (val > 100) val = 100;
                                      if (val < 0) val = 0;
                                      const updated = [...formData.milestones];
                                      updated[originalIdx] = { ...updated[originalIdx], percentage: val };
                                      handleInputChange('milestones', updated);
                                    }}
                                    style={{ 
                                      width: '70px', padding: '8px 10px', fontSize: '13px', 
                                      border: isDuplicate ? '2px solid #ef4444' : '1px solid #e2e8f0', 
                                      borderRadius: '8px', outline: 'none', backgroundColor: isDuplicate ? '#fef2f2' : '#fff', textAlign: 'center' 
                                    }}
                                  />
                                  <span style={{ fontSize: '13px', color: '#64748b' }}>%</span>
                                  {isDuplicate && <span style={{ fontSize: '10px', color: '#ef4444', marginLeft: '4px' }}>dup</span>}
                                </>
                              );
                            })()}
                          </div>
                          {/* Remove Button */}
                          <button
                            type="button"
                            onClick={() => {
                              const updated = formData.milestones.filter((_, i) => i !== originalIdx);
                              handleInputChange('milestones', updated);
                            }}
                            style={{ width: '32px', height: '32px', display: 'flex', alignItems: 'center', justifyContent: 'center', backgroundColor: '#fee2e2', color: '#dc2626', border: 'none', borderRadius: '8px', cursor: 'pointer', fontSize: '16px' }}
                            title="Remove milestone"
                          >
                            ×
                          </button>
                        </div>
                      );
                    })}
                </div>
              )}
            </div>
          </div>

          {/* Marketplace listing */}
          <GroupHeading
            title="Marketplace listing"
            description="How and where this plan appears in the client app. Listing changes go live only after the saved draft is published."
          />

          <div className="gva-plan-grid gva-plan-grid--2" style={{ marginBottom: '16px' }}>
            <Field label="Plan visibility" help="Public: every client. Selected: only the clients you choose. Hidden: not listed.">
              <select
                value={formData.visibility}
                onChange={(e) => handleInputChange('visibility', e.target.value)}
                style={{ ...fieldInputStyle, cursor: 'pointer' }}
              >
                <option value="PUBLIC">Public (All Clients)</option>
                <option value="SELECTED">Selected Clients Only</option>
                <option value="HIDDEN">Hidden (Draft)</option>
              </select>
            </Field>
            <Field label="Sale countdown end" help="Optional. Shows a countdown on the plan page until this date.">
              <input type="date" value={formData.countdownEndDate} onChange={(e) => handleInputChange('countdownEndDate', e.target.value)} style={fieldInputStyle} />
            </Field>
          </div>

          <div style={{ marginBottom: '16px' }}>
            <Field label="Extra plan notes" help="Optional free text shown below the plan terms. Prefer the Included and Excluded lists above for deliverables and exclusions.">
              <textarea value={formData.publicNotes} onChange={(e) => handleInputChange('publicNotes', e.target.value)} placeholder="Anything else the client should know..." rows={3} style={{ width: '100%', boxSizing: 'border-box', padding: '13px 15px', fontSize: '15px', border: '2px solid #e2e8f0', borderRadius: '12px', outline: 'none', resize: 'vertical', backgroundColor: '#fff' }} />
            </Field>
          </div>

          <div style={{ padding: '16px', backgroundColor: '#f8fafc', borderRadius: '14px', border: '1px solid #e2e8f0' }}>
            <p style={{ fontSize: '12px', color: '#64748b', margin: '0 0 14px', lineHeight: 1.5 }}>Visibility and display settings take effect the next time the saved draft is published.</p>
            
            {formData.visibility === 'SELECTED' && (
              <div style={{ marginTop: '12px', padding: '16px', backgroundColor: '#f8fafc', borderRadius: '12px', border: '2px solid #e2e8f0' }}>
                <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#0f172a', marginBottom: '10px' }}>Select Clients Who Can See This Plan</label>
                <div style={{ maxHeight: '200px', overflowY: 'auto' }}>
                  {users.filter(u => u.role === 'CLIENT').length === 0 ? (
                    <p style={{ fontSize: '13px', color: '#94a3b8', textAlign: 'center', padding: '12px' }}>No clients available</p>
                  ) : (
                    users.filter(u => u.role === 'CLIENT').map(user => (
                      <label key={user.id || user._id} style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '8px', cursor: 'pointer', borderRadius: '8px', transition: 'background 0.15s' }}>
                        <input 
                          type="checkbox" 
                          checked={formData.allowedClients.includes(user.id || user._id)} 
                          onChange={(e) => {
                            const userId = user.id || user._id;
                            if (e.target.checked) {
                              handleInputChange('allowedClients', [...formData.allowedClients, userId]);
                            } else {
                              handleInputChange('allowedClients', formData.allowedClients.filter(id => id !== userId));
                            }
                          }}
                          style={{ width: '18px', height: '18px', accentColor: '#3b82f6' }} 
                        />
                        <span style={{ fontSize: '14px', color: '#334155' }}>{user.name || user.identifier || user.email}</span>
                      </label>
                    ))
                  )}
                </div>
                {formData.allowedClients.length > 0 && (
                  <p style={{ fontSize: '12px', color: '#64748b', margin: '10px 0 0' }}>
                    {formData.allowedClients.length} client{formData.allowedClients.length > 1 ? 's' : ''} selected
                  </p>
                )}
              </div>
            )}
            
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '20px', marginTop: '4px' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '10px', cursor: 'pointer' }}>
                <input type="checkbox" checked={formData.isActivePlan} onChange={(e) => handleInputChange('isActivePlan', e.target.checked)} style={{ width: '20px', height: '20px', accentColor: '#28a745' }} />
                <span style={{ fontSize: '14px', fontWeight: '500', color: '#475569' }}>Live on Marketplace</span>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: '10px', cursor: 'pointer' }}>
                <input type="checkbox" checked={formData.showCreditsToClient} onChange={(e) => handleInputChange('showCreditsToClient', e.target.checked)} style={{ width: '20px', height: '20px', accentColor: '#28a745' }} />
                <span style={{ fontSize: '14px', fontWeight: '500', color: '#475569' }}>Show credit price</span>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: '10px', cursor: 'pointer' }}>
                <input type="checkbox" checked={formData.showQuantityToClient} onChange={(e) => handleInputChange('showQuantityToClient', e.target.checked)} style={{ width: '20px', height: '20px', accentColor: '#28a745' }} />
                <span style={{ fontSize: '14px', fontWeight: '500', color: '#475569' }}>Show quantity</span>
              </label>
            </div>
          </div>

          {/* Client Input Config */}
          <div style={{ marginBottom: '24px', padding: '16px', backgroundColor: (formData.requireLink || formData.requireCustomInput) ? '#eff6ff' : '#f8fafc', borderRadius: '14px', border: (formData.requireLink || formData.requireCustomInput) ? '2px solid #3b82f6' : '2px solid #e2e8f0', transition: 'all 0.2s' }}>
            <label style={{ display: 'block', fontSize: '14px', fontWeight: '700', color: '#1a1a2e', marginBottom: '14px' }}>📝 Client Input Requirements</label>
            <p style={{ fontSize: '12px', color: '#6b7280', marginBottom: '16px', margin: '0 0 16px' }}>Configure what inputs the client must provide per quantity when purchasing this plan</p>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '10px', cursor: 'pointer' }}>
                <input type="checkbox" checked={formData.requireLink} onChange={(e) => handleInputChange('requireLink', e.target.checked)} style={{ width: '18px', height: '18px', accentColor: '#3b82f6' }} />
                <span style={{ fontSize: '14px', fontWeight: '500', color: '#334155' }}>Require Link (per quantity)</span>
              </label>

              <label style={{ display: 'flex', alignItems: 'center', gap: '10px', cursor: 'pointer' }}>
                <input type="checkbox" checked={formData.requireCustomInput} onChange={(e) => handleInputChange('requireCustomInput', e.target.checked)} style={{ width: '18px', height: '18px', accentColor: '#3b82f6' }} />
                <span style={{ fontSize: '14px', fontWeight: '500', color: '#334155' }}>Require Custom Input (per quantity)</span>
              </label>

              {formData.requireCustomInput && (
                <div style={{ marginTop: '8px', padding: '14px', backgroundColor: '#fff', borderRadius: '10px', border: '1px solid #e2e8f0' }}>
                  <div style={{ marginBottom: '12px' }}>
                    <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#475569', marginBottom: '6px' }}>Input Label</label>
                    <input
                      type="text"
                      value={formData.customInputLabel}
                      onChange={(e) => handleInputChange('customInputLabel', e.target.value)}
                      placeholder="e.g. Comment, Description, Instructions"
                      style={{ width: '100%', padding: '10px 14px', fontSize: '14px', border: '2px solid #e2e8f0', borderRadius: '10px', outline: 'none', backgroundColor: '#f8fafc', boxSizing: 'border-box' }}
                    />
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#475569', marginBottom: '6px' }}>Placeholder Text</label>
                    <input
                      type="text"
                      value={formData.customInputPlaceholder}
                      onChange={(e) => handleInputChange('customInputPlaceholder', e.target.value)}
                      placeholder="e.g. Write your comment here..."
                      style={{ width: '100%', padding: '10px 14px', fontSize: '14px', border: '2px solid #e2e8f0', borderRadius: '10px', outline: 'none', backgroundColor: '#f8fafc', boxSizing: 'border-box' }}
                    />
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Section Assignment (Home Dashboard) */}
          <div style={{ marginBottom: '32px', padding: '20px', backgroundColor: '#f0fdf4', borderRadius: '16px', border: '2px solid #bbf7d0' }}>
            <label style={{ display: 'block', fontSize: '14px', fontWeight: '700', color: '#166534', marginBottom: '14px' }}>📍 Home Dashboard Sections</label>
            <p style={{ fontSize: '12px', color: '#6b7280', marginBottom: '16px' }}>Assign this plan to appear in specific sections on the client home page</p>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '16px' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '10px', cursor: 'pointer', padding: '10px 16px', backgroundColor: formData.isFeatured ? '#dcfce7' : '#fff', borderRadius: '12px', border: formData.isFeatured ? '2px solid #22c55e' : '2px solid #e5e7eb', transition: 'all 0.2s' }}>
                <input type="checkbox" checked={formData.isFeatured} onChange={(e) => handleInputChange('isFeatured', e.target.checked)} style={{ width: '18px', height: '18px', accentColor: '#22c55e' }} />
                <span style={{ fontSize: '13px', fontWeight: '600', color: formData.isFeatured ? '#166534' : '#6b7280' }}>⭐ Featured</span>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: '10px', cursor: 'pointer', padding: '10px 16px', backgroundColor: formData.isPopular ? '#fff7ed' : '#fff', borderRadius: '12px', border: formData.isPopular ? '2px solid #f97316' : '2px solid #e5e7eb', transition: 'all 0.2s' }}>
                <input type="checkbox" checked={formData.isPopular} onChange={(e) => handleInputChange('isPopular', e.target.checked)} style={{ width: '18px', height: '18px', accentColor: '#f97316' }} />
                <span style={{ fontSize: '13px', fontWeight: '600', color: formData.isPopular ? '#c2410c' : '#6b7280' }}>🏆 Popular</span>
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: '10px', cursor: 'pointer', padding: '10px 16px', backgroundColor: formData.isNew ? '#eff6ff' : '#fff', borderRadius: '12px', border: formData.isNew ? '2px solid #3b82f6' : '2px solid #e5e7eb', transition: 'all 0.2s' }}>
                <input type="checkbox" checked={formData.isNew} onChange={(e) => handleInputChange('isNew', e.target.checked)} style={{ width: '18px', height: '18px', accentColor: '#3b82f6' }} />
                <span style={{ fontSize: '13px', fontWeight: '600', color: formData.isNew ? '#1d4ed8' : '#6b7280' }}>🆕 New Arrival</span>
              </label>
            </div>
          </div>

          {/* INTERNAL — never shown to clients */}
          <GroupHeading
            title="Internal settings"
            description="Admin-only values. They are never shown on the Marketplace, the plan page or checkout."
            badge="Internal only"
          />

          <div style={{ marginBottom: '24px', padding: '20px', backgroundColor: '#fffbeb', borderRadius: '14px', border: '2px solid #fde68a' }}>
            <h4 style={{ fontSize: '13px', fontWeight: '700', color: '#475569', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: '6px' }}>💰 Plan commission (credit consumption)</h4>
            <p style={{ fontSize: '12px', color: '#94a3b8', marginBottom: '16px', margin: '0 0 16px' }}>Recipients earn commission on the credits consumed by this plan's task — never merely because the plan was purchased. These defaults are snapshotted onto tasks created from this plan.</p>

            <div style={{ marginBottom: '20px', padding: '14px', backgroundColor: '#fff', borderRadius: '12px', border: '2px solid #f59e0b' }}>
              <Field label="Commission value (₹)" help="Rupee amount used as the basis for this plan's commission. Leave empty to calculate from credits instead. Never shown to clients.">
                <input
                  type="number"
                  min="0"
                  value={formData.commissionBaseAmount}
                  onChange={(e) => handleInputChange('commissionBaseAmount', e.target.value)}
                  placeholder="e.g. 400"
                  style={{ ...fieldInputStyle, borderColor: '#f59e0b', backgroundColor: '#fffbeb', maxWidth: '260px' }}
                />
              </Field>
            </div>
            
            {/* Default Commission Recipients (direct CLIENT Users) */}
            <div style={{ marginBottom: '20px' }}>
              <label style={{ display: 'block', fontSize: '12px', fontWeight: '600', color: '#475569', marginBottom: '10px' }}>Plan Commission Recipients</label>
              {defaultAssignedUsers.map((member, idx) => {
                const selectedUserIds = defaultAssignedUsers.map(m => m.userId).filter(Boolean);
                return (
                  <div key={idx} style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginBottom: '10px', alignItems: 'center', padding: '12px', backgroundColor: '#fff', borderRadius: '10px', border: '2px solid #e2e8f0' }}>
                    <select
                      value={member.userId}
                      onChange={(e) => updateDefaultMember(idx, 'userId', e.target.value)}
                      style={{ flex: '1 1 60%', minWidth: '0', padding: '10px 12px', fontSize: '13px', border: '2px solid #e2e8f0', borderRadius: '8px', backgroundColor: '#fff', boxSizing: 'border-box' }}
                    >
                      <option value="">Select user...</option>
                      {clientUsers.filter(u => !selectedUserIds.includes(u.id) || u.id === member.userId).map(u => (
                        <option key={u.id} value={u.id}>{u.name || u.identifier}</option>
                      ))}
                    </select>
                    <input
                      type="number"
                      value={member.percentage}
                      onChange={(e) => updateDefaultMember(idx, 'percentage', e.target.value)}
                      placeholder="%"
                      min="0"
                      max="100"
                      style={{ flex: '0 0 70px', width: '70px', padding: '10px 8px', fontSize: '13px', border: '2px solid #e2e8f0', borderRadius: '8px', textAlign: 'center', boxSizing: 'border-box' }}
                    />
                    <button type="button" onClick={() => removeDefaultMember(idx)} style={{ flex: '0 0 36px', padding: '8px 12px', fontSize: '14px', border: 'none', backgroundColor: '#fee2e2', color: '#dc2626', borderRadius: '8px', cursor: 'pointer' }}>✕</button>
                  </div>
                );
              })}
              {defaultAssignedUsers.length > 0 && (
                <div style={{ marginBottom: '10px', fontSize: '12px', fontWeight: '600', color: defaultMembersTotal > 100 ? '#dc2626' : '#16a34a' }}>
                  Total: {defaultMembersTotal}% {defaultMembersTotal > 100 && '⚠️ Exceeds 100%'}
                </div>
              )}
              <button type="button" onClick={addDefaultMember} disabled={defaultMembersTotal >= 100} style={{ padding: '10px 16px', fontSize: '13px', fontWeight: '600', border: '2px dashed #cbd5e1', borderRadius: '8px', backgroundColor: '#fff', color: '#475569', cursor: 'pointer', width: '100%' }}>+ Add Commission Recipient</button>
            </div>

            {/* Cost Breakdown */}
            <div>
              <label style={{ display: 'block', fontSize: '12px', fontWeight: '600', color: '#475569', marginBottom: '10px' }}>Default Cost Breakdown</label>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(90px, 1fr))', gap: '12px' }}>
                <div>
                  <label style={{ display: 'block', fontSize: '11px', fontWeight: '600', color: '#64748b', marginBottom: '4px' }}>Expenses</label>
                  <input type="number" min="0" value={defaultCostBreakdown.expenses} onChange={(e) => { setDefaultCostBreakdown(prev => ({ ...prev, expenses: Math.max(0, Number(e.target.value) || 0) })); setHasChanges(true); }} style={{ width: '100%', padding: '10px 12px', fontSize: '13px', border: '2px solid #e2e8f0', borderRadius: '8px', boxSizing: 'border-box' }} />
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: '11px', fontWeight: '600', color: '#64748b', marginBottom: '4px' }}>Tax</label>
                  <input type="number" min="0" value={defaultCostBreakdown.tax} onChange={(e) => { setDefaultCostBreakdown(prev => ({ ...prev, tax: Math.max(0, Number(e.target.value) || 0) })); setHasChanges(true); }} style={{ width: '100%', padding: '10px 12px', fontSize: '13px', border: '2px solid #e2e8f0', borderRadius: '8px', boxSizing: 'border-box' }} />
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: '11px', fontWeight: '600', color: '#64748b', marginBottom: '4px' }}>Other</label>
                  <input type="number" min="0" value={defaultCostBreakdown.other} onChange={(e) => { setDefaultCostBreakdown(prev => ({ ...prev, other: Math.max(0, Number(e.target.value) || 0) })); setHasChanges(true); }} style={{ width: '100%', padding: '10px 12px', fontSize: '13px', border: '2px solid #e2e8f0', borderRadius: '8px', boxSizing: 'border-box' }} />
                </div>
              </div>
            </div>
            
            {defaultAssignedUsers.length > 0 && (
              <div style={{ marginTop: '12px', padding: '8px 12px', backgroundColor: '#eff6ff', borderRadius: '8px', fontSize: '11px', color: '#3b82f6' }}>
                ℹ️ When a client purchases this plan, these users are snapshotted onto the task as its commission recipients. The commission itself is earned only when that task's service is completed and the credits are consumed.
              </div>
            )}
          </div>

          {/* Save Button */}
          <div className="gva-plan-save" style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: '12px', paddingTop: '16px', borderTop: '1px solid #eef2f7' }}>
            <p style={{ flex: '1 1 100%', fontSize: '12px', color: '#64748b', margin: '0 0 4px', lineHeight: 1.55 }}>
              Saving stores internal settings immediately. Public fields — prices, campaign details, plan content and visibility — are saved as a draft; publish it from “Draft, review and publish” at the top of this page.
            </p>
            <button onClick={() => navigate('/plans')} style={{ padding: '14px 28px', backgroundColor: '#f8f9fa', color: '#495057', fontSize: '14px', fontWeight: '600', borderRadius: '14px', border: 'none', cursor: 'pointer' }}>
              Cancel
            </button>
            <button onClick={handleSave} disabled={saving} style={{ padding: '14px 28px', backgroundColor: saving ? '#81c784' : '#28a745', color: '#fff', fontSize: '14px', fontWeight: '700', borderRadius: '14px', border: 'none', cursor: saving ? 'not-allowed' : 'pointer', display: 'flex', alignItems: 'center', gap: '8px', boxShadow: saving ? 'none' : '0 6px 20px rgba(40,167,69,0.35)' }}>
              {saving ? (
                <>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" style={{ animation: 'spin 1s linear infinite' }}>
                    <circle cx="12" cy="12" r="10" strokeOpacity="0.25" />
                    <path d="M12 2a10 10 0 0 1 10 10" strokeLinecap="round" />
                  </svg>
                  Saving...
                </>
              ) : 'Save Draft / Internal Settings'}
            </button>
          </div>
        </div>
      </div>
      
      {/* Delete Confirmation Modal */}
      {showDeleteModal && (
        <>
          <div 
            onClick={() => !deleting && !deleteResult && setShowDeleteModal(false)}
            style={{ position: 'fixed', inset: 0, backgroundColor: 'rgba(15,23,42,0.6)', backdropFilter: 'blur(8px)', zIndex: 100 }}
          />
          <div style={{
            position: 'fixed', top: '50%', left: '50%', transform: 'translate(-50%, -50%)',
            backgroundColor: '#fff', borderRadius: '20px', padding: '32px', width: '90%', maxWidth: '420px',
            zIndex: 110, boxShadow: '0 25px 50px -12px rgba(0,0,0,0.25)'
          }}>
            {deleteResult ? (
              // Result view
              <div style={{ textAlign: 'center' }}>
                <div style={{ width: '64px', height: '64px', borderRadius: '50%', backgroundColor: deleteResult.action === 'deleted' ? '#dcfce7' : '#fef3c7', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 20px', fontSize: '28px' }}>
                  {deleteResult.action === 'deleted' ? '✅' : '📦'}
                </div>
                <h3 style={{ fontSize: '18px', fontWeight: '700', color: '#0f172a', marginBottom: '12px' }}>
                  {deleteResult.action === 'deleted' ? 'Plan Deleted' : 'Plan Archived'}
                </h3>
                <p style={{ fontSize: '14px', color: '#64748b', marginBottom: '24px', lineHeight: 1.6 }}>
                  {deleteResult.message}
                </p>
                {deleteResult.action === 'deleted' ? (
                  <p style={{ fontSize: '13px', color: '#94a3b8' }}>Redirecting to plans...</p>
                ) : (
                  <button 
                    onClick={() => { setShowDeleteModal(false); setDeleteResult(null); }}
                    style={{ padding: '12px 24px', backgroundColor: '#6366f1', color: '#fff', borderRadius: '12px', border: 'none', fontSize: '14px', fontWeight: '600', cursor: 'pointer' }}
                  >
                    Done
                  </button>
                )}
              </div>
            ) : (
              // Confirmation view
              <>
                <div style={{ textAlign: 'center', marginBottom: '24px' }}>
                  <div style={{ width: '64px', height: '64px', borderRadius: '50%', backgroundColor: '#fef2f2', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 16px', fontSize: '28px' }}>
                    🗑️
                  </div>
                  <h3 style={{ fontSize: '18px', fontWeight: '700', color: '#0f172a', marginBottom: '8px' }}>Delete Plan?</h3>
                  <p style={{ fontSize: '14px', color: '#64748b', lineHeight: 1.6 }}>
                    If this plan has been purchased by clients, it will be <strong>archived</strong> (hidden) instead of deleted. Existing tasks will not be affected.
                  </p>
                </div>
                <div style={{ display: 'flex', gap: '12px' }}>
                  <button 
                    onClick={() => setShowDeleteModal(false)}
                    disabled={deleting}
                    style={{ flex: 1, padding: '14px', backgroundColor: '#f1f5f9', color: '#64748b', borderRadius: '12px', border: 'none', fontSize: '14px', fontWeight: '600', cursor: 'pointer' }}
                  >
                    Cancel
                  </button>
                  <button 
                    onClick={handleDelete}
                    disabled={deleting}
                    style={{ flex: 1, padding: '14px', backgroundColor: '#dc2626', color: '#fff', borderRadius: '12px', border: 'none', fontSize: '14px', fontWeight: '600', cursor: deleting ? 'not-allowed' : 'pointer' }}
                  >
                    {deleting ? 'Deleting...' : 'Delete'}
                  </button>
                </div>
              </>
            )}
          </div>
        </>
      )}
      
      <style>{`
        @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }
        @keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }

        /* Section layout — minmax(0, 1fr) prevents inputs from overflowing their column */
        .gva-plan-grid { display: grid; gap: 16px; }
        .gva-plan-grid--2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .gva-plan-grid--3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
        .gva-plan-grid > * { min-width: 0; }

        @media (max-width: 860px) {
          .gva-plan-grid--3 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        }
        @media (max-width: 640px) {
          .gva-plan-page { padding: 16px 12px !important; }
          .gva-plan-card { padding: 18px 16px !important; border-radius: 18px !important; }
          .gva-plan-header { flex-wrap: wrap; gap: 12px; }
          .gva-plan-grid--2, .gva-plan-grid--3 { grid-template-columns: minmax(0, 1fr); }
          .gva-plan-save { flex-direction: column; }
          .gva-plan-save > button { width: 100%; justify-content: center; }
        }
        
        /* Quill Editor Styling */
        .quill-wrapper .ql-toolbar {
          border: none !important;
          border-bottom: 1px solid #e9ecef !important;
          background: #f8fafc !important;
          border-radius: 14px 14px 0 0 !important;
          padding: 10px 12px !important;
        }
        .quill-wrapper .ql-container {
          border: none !important;
          font-family: inherit !important;
          font-size: 15px !important;
        }
        .quill-wrapper .ql-editor {
          min-height: 150px !important;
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
      `}</style>
    </div>
  );
};

export default PlanDetail;
