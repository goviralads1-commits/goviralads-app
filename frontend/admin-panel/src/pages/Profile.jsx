import React, { useState, useEffect } from 'react';
import api from '../services/api';
import Header from '../components/Header';
import { useNavigate, useLocation } from 'react-router-dom';
import { isPushEnabled, enablePushNotifications, disablePushNotifications } from '../services/pushService';

const Profile = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const [activeView, setActiveView] = useState(() => {
    // Check if navigated with state to open User Manager
    return location.state?.activeTab === 'users' ? 'userManager' : 'myProfile';
  });
  const [adminProfile, setAdminProfile] = useState(null);
  const [adminStats, setAdminStats] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [showStatsPanel, setShowStatsPanel] = useState(false);
  const [editMode, setEditMode] = useState(false);
  const [profileForm, setProfileForm] = useState({ 
    name: '', 
    avatarUrl: '', 
    phone: '',
    designation: '',
    company: '',
    timezone: 'UTC',
    language: 'en',
    appName: '', 
    logoUrl: '', 
    tagline: '',
    accentColor: '#6366f1',
    secondaryColor: '#22c55e'
  });
  const [passwordData, setPasswordData] = useState({ currentPassword: '', newPassword: '', confirmPassword: '' });
  const [passwordError, setPasswordError] = useState('');
  const [passwordSuccess, setPasswordSuccess] = useState('');
  // Brand logo upload (animated GIF or static image). The uploaded Cloudinary
  // URL is written straight into profileForm.logoUrl so it is saved by the
  // existing Save flow and rendered by the existing Live Preview <img>, which
  // animates GIFs natively.
  const [uploadingLogo, setUploadingLogo] = useState(false);
  const [logoError, setLogoError] = useState('');

  // User Manager State
  const [users, setUsers] = useState([]);
  const [usersLoading, setUsersLoading] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [sortBy, setSortBy] = useState('createdAt');
  const [sortOrder, setSortOrder] = useState('desc');
  const [pagination, setPagination] = useState({ page: 1, limit: 20, total: 0, totalPages: 0 });

  // User Detail State
  const [selectedUser, setSelectedUser] = useState(null);
  const [userDetail, setUserDetail] = useState(null);
  const [userStats, setUserStats] = useState(null);
  const [userTasks, setUserTasks] = useState([]);
  const [userWallet, setUserWallet] = useState({ balance: 0, transactions: [] });
  const [userPurchases, setUserPurchases] = useState([]);
  const [userResponses, setUserResponses] = useState([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [activeUserTab, setActiveUserTab] = useState('overview');

  // Modals
  const [showWalletModal, setShowWalletModal] = useState(false);
  const [walletAction, setWalletAction] = useState({ type: 'ADD', amount: '', description: '' });
  const [showNoticeModal, setShowNoticeModal] = useState(false);
  const [noticeData, setNoticeData] = useState({ title: '', content: '', type: 'NOTICE', responseRequired: false, responseType: 'NONE' });
  const [showTaskModal, setShowTaskModal] = useState(false);
  const [taskData, setTaskData] = useState({ title: '', description: '', creditCost: 0, priority: 'NORMAL' });
  const [plans, setPlans] = useState([]);
  const [showPlanModal, setShowPlanModal] = useState(false);
  const [selectedPlanId, setSelectedPlanId] = useState('');
  const [showSuspendModal, setShowSuspendModal] = useState(false);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [showPasswordResetModal, setShowPasswordResetModal] = useState(false);
  const [passwordResetData, setPasswordResetData] = useState({ newPassword: '', confirmPassword: '' });

  const [showCreateUserModal, setShowCreateUserModal] = useState(false);
  const [createUserData, setCreateUserData] = useState({ identifier: '', password: '', confirmPassword: '', role: 'CLIENT', status: 'ACTIVE', name: '', phone: '', company: '' });
  const [clientSettings, setClientSettings] = useState({ defaultUploadFolder: '', designation: '' });
  const [designationOptions, setDesignationOptions] = useState([]);
  // USER-LEVEL PAYMENT COMMISSION (Admin → Users). Recipients are existing
  // CLIENT users; the Employee/Designation mechanisms are not used here.
  const [commissionRecipients, setCommissionRecipients] = useState([]);
  const [commissionDraft, setCommissionDraft] = useState([]);
  const [recipientOptions, setRecipientOptions] = useState([]);
  const [savingCommissionRecipients, setSavingCommissionRecipients] = useState(false);
  const [savingClientSettings, setSavingClientSettings] = useState(false);
  const [toast, setToast] = useState({ show: false, message: '', type: 'success' });

  // Employee Management State
  const [employeeAssignments, setEmployeeAssignments] = useState([]);
  const [employeeAssignmentsLoading, setEmployeeAssignmentsLoading] = useState(false);
  const [availableEmployees, setAvailableEmployees] = useState([]);
  const [availableRoles, setAvailableRoles] = useState([]);
  const [roleAssignments, setRoleAssignments] = useState({}); // { roleKey: [{ employeeId, assignmentId, employee }] }
  const [roleSaving, setRoleSaving] = useState({}); // { roleKey: true/false }
  const [addingEmployeeForRole, setAddingEmployeeForRole] = useState(null); // roleKey being added
  const [newEmployeeSelection, setNewEmployeeSelection] = useState({}); // { roleKey: employeeId }

  // Push notification state
  const [pushEnabled, setPushEnabled] = useState(false);
  const [pushLoading, setPushLoading] = useState(false);

  useEffect(() => {
    fetchAdminProfile();
    fetchPlans();
    // Check push notification status
    setPushEnabled(isPushEnabled());
  }, []);

  // Scroll lock effect for modals
  useEffect(() => {
    const hasOpenModal = showWalletModal || showNoticeModal || showTaskModal || showPlanModal ||
                         showSuspendModal || showDeleteModal || showCreateUserModal;
    
    if (hasOpenModal) {
      document.body.classList.add('modal-open');
    } else {
      document.body.classList.remove('modal-open');
    }
    
    return () => document.body.classList.remove('modal-open');
  }, [showWalletModal, showNoticeModal, showTaskModal, showPlanModal, showSuspendModal, showDeleteModal, showCreateUserModal]);

  // ESC key handler for modals
  useEffect(() => {
    const handleEscKey = (e) => {
      if (e.key === 'Escape') {
        if (showCreateUserModal) setShowCreateUserModal(false);
        else if (showWalletModal) setShowWalletModal(false);
        else if (showNoticeModal) setShowNoticeModal(false);
        else if (showTaskModal) setShowTaskModal(false);
        else if (showPlanModal) setShowPlanModal(false);
        else if (showSuspendModal) setShowSuspendModal(false);
        else if (showDeleteModal) setShowDeleteModal(false);
      }
    };
    
    document.addEventListener('keydown', handleEscKey);
    return () => document.removeEventListener('keydown', handleEscKey);
  }, [showCreateUserModal, showWalletModal, showNoticeModal, showTaskModal, showPlanModal, showSuspendModal, showDeleteModal]);

  useEffect(() => {
    if (activeView === 'userManager') {
      fetchUsers();
    }
  }, [activeView, searchQuery, statusFilter, sortBy, sortOrder, pagination.page]);

  const fetchAdminProfile = async () => {
    try {
      setLoading(true);
      const res = await api.get('/admin/profile');
      setAdminProfile(res.data.profile);
      setAdminStats(res.data.stats);
      // Initialize form with profile data
      const p = res.data.profile || {};
      setProfileForm({
        name: p.name || p.identifier || '',
        avatarUrl: p.avatarUrl || '',
        phone: p.phone || '',
        designation: p.designation || '',
        company: p.company || '',
        timezone: p.timezone || 'UTC',
        language: p.language || 'en',
        appName: p.appName || 'Go Viral Ads',
        logoUrl: p.logoUrl || '',
        tagline: p.tagline || '',
        accentColor: p.accentColor || '#6366f1',
        secondaryColor: p.secondaryColor || '#22c55e',
      });
    } catch (err) {
      // Silent fail - show empty state
    } finally {
      setLoading(false);
    }
  };

  const handleSaveProfile = async () => {
    try {
      setSaving(true);
      await api.patch('/admin/profile', profileForm);
      fetchAdminProfile();
      setEditMode(false);
    } catch (err) {
      showToast(err.response?.data?.error || 'Failed to save profile', 'error');
    } finally {
      setSaving(false);
    }
  };

  // Upload a logo file (animated GIF or static image) to Cloudinary via the
  // admin-only /upload/brand-logo endpoint, then store the returned URL in the
  // form. Client-side type/size checks mirror the server-side multer limits so
  // the admin gets instant feedback; the server still re-validates.
  const handleLogoFileUpload = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // allow re-selecting the same file after an error
    if (!file) return;
    setLogoError('');
    const allowed = ['image/gif', 'image/jpeg', 'image/png', 'image/webp'];
    if (!allowed.includes(file.type)) {
      setLogoError('Only GIF, JPG, PNG or WebP images are allowed.');
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setLogoError('Logo too large. Maximum 5MB allowed.');
      return;
    }
    try {
      setUploadingLogo(true);
      const formData = new FormData();
      formData.append('image', file);
      const res = await api.post('/upload/brand-logo', formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
        timeout: 0
      });
      if (res.data?.url) {
        setProfileForm(prev => ({ ...prev, logoUrl: res.data.url }));
      }
    } catch (err) {
      setLogoError(err.response?.data?.error || 'Logo upload failed. Please try again.');
    } finally {
      setUploadingLogo(false);
    }
  };

  const handleChangePassword = async () => {
    setPasswordError('');
    setPasswordSuccess('');
    
    if (!passwordData.currentPassword || !passwordData.newPassword) {
      setPasswordError('Please fill in all fields');
      return;
    }
    if (passwordData.newPassword !== passwordData.confirmPassword) {
      setPasswordError('New passwords do not match');
      return;
    }
    if (passwordData.newPassword.length < 6) {
      setPasswordError('Password must be at least 6 characters');
      return;
    }

    try {
      setSaving(true);
      await api.post('/admin/profile/change-password', {
        currentPassword: passwordData.currentPassword,
        newPassword: passwordData.newPassword,
      });
      setPasswordSuccess('Password changed successfully!');
      setPasswordData({ currentPassword: '', newPassword: '', confirmPassword: '' });
    } catch (err) {
      setPasswordError(err.response?.data?.error || 'Failed to change password');
    } finally {
      setSaving(false);
    }
  };

  const handleLogout = () => {
    localStorage.removeItem('token');
    window.location.href = '/login';
  };

  const fetchUsers = async () => {
    try {
      setUsersLoading(true);
      const params = new URLSearchParams();
      params.append('page', pagination.page);
      params.append('limit', pagination.limit);
      params.append('sort', sortBy);
      params.append('order', sortOrder);
      if (searchQuery) params.append('search', searchQuery);
      if (statusFilter) params.append('status', statusFilter);

      const res = await api.get(`/admin/users?${params.toString()}`);
      setUsers(res.data.users);
      setPagination(res.data.pagination);
    } catch (err) {
      // Silent fail - show empty state
    } finally {
      setUsersLoading(false);
    }
  };

  const fetchPlans = async () => {
    try {
      const res = await api.get('/admin/tasks?isListedInPlans=true&limit=100');
      setPlans(res.data.tasks || []);
    } catch (err) {
      // Silent fail
    }
  };

  const fetchUserDetail = async (userId) => {
    try {
      setDetailLoading(true);
      const [detailRes, tasksRes, walletRes, purchasesRes, responsesRes, designRes, assignableRes] = await Promise.all([
        api.get(`/admin/users/${userId}`),
        api.get(`/admin/users/${userId}/tasks`),
        api.get(`/admin/users/${userId}/wallet`),
        api.get(`/admin/users/${userId}/purchases`),
        api.get(`/admin/users/${userId}/responses`),
        api.get('/admin/designation-options').catch(() => ({ data: { designations: [] } })),
        api.get('/admin/assignable-clients').catch(() => ({ data: { users: [] } })),
      ]);
      setUserDetail(detailRes.data.user);
      setClientSettings({ defaultUploadFolder: detailRes.data.user.defaultUploadFolder || '', designation: detailRes.data.user.profile?.designation || '' });
      setDesignationOptions(designRes.data.designations || []);
      const savedRecipients = detailRes.data.commissionRecipients || [];
      setCommissionRecipients(savedRecipients);
      setCommissionDraft(savedRecipients.map(r => ({ userId: r.userId, percentage: r.percentage })));
      setRecipientOptions(assignableRes.data.users || []);
      setUserStats(detailRes.data.stats);
      setUserTasks(tasksRes.data.tasks);
      setUserWallet({ balance: walletRes.data.balance, transactions: walletRes.data.transactions });
      setUserPurchases(purchasesRes.data.purchases);
      setUserResponses(responsesRes.data.responses);
    } catch (err) {
      // Silent fail
    } finally {
      setDetailLoading(false);
    }
  };

  const fetchEmployeeAssignments = async (clientId) => {
    try {
      setEmployeeAssignmentsLoading(true);
      const res = await api.get(`/admin/employees/clients/${clientId}/assignments`);
      const assignments = res.data.assignments || [];
      setEmployeeAssignments(assignments);
      // Build roleAssignments map: { roleKey: [{ employeeId, assignmentId, employee }] }
      const roleMap = {};
      assignments.forEach(a => {
        if (a.role && a.status === 'ACTIVE') {
          if (!roleMap[a.role]) {
            roleMap[a.role] = [];
          }
          roleMap[a.role].push({
            employeeId: a.employee?.id || '',
            assignmentId: a.id,
            employee: a.employee,
          });
        }
      });
      setRoleAssignments(roleMap);
    } catch (err) {
      setEmployeeAssignments([]);
      setRoleAssignments({});
    } finally {
      setEmployeeAssignmentsLoading(false);
    }
  };

  const fetchAvailableEmployees = async () => {
    try {
      const res = await api.get('/admin/employees?status=ACTIVE');
      setAvailableEmployees(res.data.employees || []);
    } catch (err) {
      setAvailableEmployees([]);
    }
  };

  const fetchAvailableRoles = async () => {
    try {
      const res = await api.get('/admin/employees/roles');
      setAvailableRoles(res.data.roles || []);
    } catch (err) {
      setAvailableRoles([]);
    }
  };

  const handleRoleAssignment = async (roleKey, employeeId) => {
    if (!selectedUser) return;
    const currentAssignments = roleAssignments[roleKey] || [];
    
    // If no employee selected, do nothing (use remove function instead)
    if (!employeeId) {
      return;
    }
    
    // Check if this employee is already assigned to this role
    if (currentAssignments.some(a => a.employeeId === employeeId)) {
      showToast('Employee already assigned to this role', 'error');
      return;
    }
    
    // Assign new employee to role
    try {
      setRoleSaving(prev => ({ ...prev, [roleKey]: true }));
      // Create new assignment - commission comes from Employee model
      const res = await api.post(`/admin/employees/clients/${selectedUser.id}/assignments`, {
        employeeId,
      });
      // Update local state
      const newAssignment = res.data.assignment;
      setRoleAssignments(prev => ({
        ...prev,
        [roleKey]: [
          ...(prev[roleKey] || []),
          {
            employeeId,
            assignmentId: newAssignment?.id || '',
            employee: newAssignment?.employee,
          }
        ]
      }));
      showToast('Employee assigned');
      setAddingEmployeeForRole(null);
      setNewEmployeeSelection(prev => ({ ...prev, [roleKey]: '' }));
      fetchEmployeeAssignments(selectedUser.id);
    } catch (err) {
      showToast(err.response?.data?.error || 'Failed to assign employee', 'error');
    } finally {
      setRoleSaving(prev => ({ ...prev, [roleKey]: false }));
    }
  };

  const handleRemoveEmployeeFromRole = async (roleKey, assignmentId) => {
    if (!selectedUser) return;
    
    try {
      setRoleSaving(prev => ({ ...prev, [roleKey]: true }));
      await api.delete(`/admin/employees/clients/${selectedUser.id}/assignments/${assignmentId}`);
      setRoleAssignments(prev => ({
        ...prev,
        [roleKey]: (prev[roleKey] || []).filter(a => a.assignmentId !== assignmentId)
      }));
      showToast('Employee unassigned');
      fetchEmployeeAssignments(selectedUser.id);
    } catch (err) {
      showToast(err.response?.data?.error || 'Failed to unassign employee', 'error');
    } finally {
      setRoleSaving(prev => ({ ...prev, [roleKey]: false }));
    }
  };



  const handleSelectUser = (user) => {
    setSelectedUser(user);
    setActiveUserTab('overview');
    fetchUserDetail(user.id);
    fetchEmployeeAssignments(user.id);
    fetchAvailableEmployees();
    fetchAvailableRoles();
  };

  const handleBackToList = () => {
    setSelectedUser(null);
    setUserDetail(null);
    setActiveUserTab('overview');
    setEmployeeAssignments([]);
    setRoleAssignments({});
    setAddingEmployeeForRole(null);
    setNewEmployeeSelection({});
  };

  const showToast = (message, type = 'success') => {
    setToast({ show: true, message, type });
    setTimeout(() => setToast({ show: false, message: '', type: 'success' }), 3000);
  };

  const handleSuspendUser = async (userId) => {
    setShowSuspendModal(false);
    try {
      setSaving(true);
      await api.post(`/admin/users/${userId}/suspend`);
      showToast('User suspended successfully');
      fetchUserDetail(userId);
      fetchUsers();
    } catch (err) {
      showToast(err.response?.data?.error || 'Failed to suspend user', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleActivateUser = async (userId) => {
    try {
      setSaving(true);
      await api.post(`/admin/users/${userId}/activate`);
      showToast('User activated successfully');
      fetchUserDetail(userId);
      fetchUsers();
    } catch (err) {
      showToast(err.response?.data?.error || 'Failed to activate user', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteUser = async (userId) => {
    setShowDeleteModal(false);
    try {
      setSaving(true);
      await api.delete(`/admin/users/${userId}`);
      showToast('User deleted successfully');
      handleBackToList();
      fetchUsers();
    } catch (err) {
      showToast(err.response?.data?.error || 'Failed to delete user', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handlePasswordReset = async () => {
    if (passwordResetData.newPassword !== passwordResetData.confirmPassword) {
      showToast('Passwords do not match', 'error');
      return;
    }
    
    if (passwordResetData.newPassword.length < 6) {
      showToast('Password must be at least 6 characters', 'error');
      return;
    }
    
    try {
      setSaving(true);
      await api.post(`/admin/users/${selectedUser.id}/reset-password`, {
        newPassword: passwordResetData.newPassword
      });
      showToast('Password reset successfully');
      setShowPasswordResetModal(false);
      setPasswordResetData({ newPassword: '', confirmPassword: '' });
    } catch (err) {
      showToast(err.response?.data?.error || 'Failed to reset password', 'error');
    } finally {
      setSaving(false);
    }
  };


  const handleWalletAction = async () => {
    if (!walletAction.amount || isNaN(parseFloat(walletAction.amount))) {
      showToast('Please enter a valid amount', 'error');
      return;
    }
    try {
      setSaving(true);
      await api.post(`/admin/users/${selectedUser.id}/wallet`, {
        type: walletAction.type,
        amount: parseFloat(walletAction.amount),
        description: walletAction.description,
      });
      setShowWalletModal(false);
      setWalletAction({ type: 'ADD', amount: '', description: '' });
      showToast('Wallet updated successfully');
      fetchUserDetail(selectedUser.id);
    } catch (err) {
      showToast(err.response?.data?.error || 'Failed to modify wallet', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleSendNotice = async () => {
    if (!noticeData.title || !noticeData.content) {
      showToast('Title and content are required', 'error');
      return;
    }
    try {
      setSaving(true);
      await api.post(`/admin/users/${selectedUser.id}/notice`, noticeData);
      setShowNoticeModal(false);
      setNoticeData({ title: '', content: '', type: 'NOTICE', responseRequired: false, responseType: 'NONE' });
      showToast('Notice sent successfully');
    } catch (err) {
      showToast(err.response?.data?.error || 'Failed to send notice', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleCreateTask = async () => {
    if (!taskData.title) {
      showToast('Title is required', 'error');
      return;
    }
    try {
      setSaving(true);
      const response = await api.post(`/admin/users/${selectedUser.id}/create-task`, taskData);
      setShowTaskModal(false);
      setTaskData({ title: '', description: '', creditCost: 0, priority: 'NORMAL' });
      showToast('Task created successfully');
      fetchUserDetail(selectedUser.id);
      // Navigate to task detail
      if (response.data.task?.id) {
        navigate(`/tasks/${response.data.task.id}`);
      }
    } catch (err) {
      showToast(err.response?.data?.error || 'Failed to create task', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleAssignPlan = async () => {
    if (!selectedPlanId) {
      showToast('Please select a plan', 'error');
      return;
    }
    try {
      setSaving(true);
      await api.post(`/admin/users/${selectedUser.id}/assign-plan`, { planId: selectedPlanId });
      setShowPlanModal(false);
      setSelectedPlanId('');
      showToast('Plan assigned successfully');
      fetchUserDetail(selectedUser.id);
    } catch (err) {
      showToast(err.response?.data?.error || 'Failed to assign plan', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleSaveClientSettings = async () => {
    if (!selectedUser) return;
    try {
      setSavingClientSettings(true);
      await api.patch(`/admin/users/${selectedUser.id}`, {
        defaultUploadFolder: clientSettings.defaultUploadFolder.trim(),
        designation: clientSettings.designation.trim()
      });
      showToast('Client settings saved');
      fetchUserDetail(selectedUser.id);
    } catch (err) {
      showToast(err.response?.data?.error || 'Failed to save settings', 'error');
    } finally {
      setSavingClientSettings(false);
    }
  };

  const addCommissionRecipient = () => {
    setCommissionDraft(prev => [...prev, { userId: '', percentage: '' }]);
  };

  const updateCommissionRecipient = (index, field, value) => {
    setCommissionDraft(prev => prev.map((row, i) => i === index ? { ...row, [field]: value } : row));
  };

  const removeCommissionRecipient = (index) => {
    setCommissionDraft(prev => prev.filter((_, i) => i !== index));
  };

  const handleSaveCommissionRecipients = async () => {
    if (!selectedUser) return;

    const cleaned = commissionDraft
      .filter(row => row.userId)
      .map(row => ({ userId: row.userId, percentage: Number(row.percentage) }));
    const ids = cleaned.map(row => row.userId);

    if (new Set(ids).size !== ids.length) {
      showToast('Each recipient can only be selected once', 'error');
      return;
    }
    if (cleaned.some(row => !Number.isFinite(row.percentage) || row.percentage <= 0 || row.percentage > 100)) {
      showToast('Each percentage must be greater than 0 and at most 100', 'error');
      return;
    }
    if (cleaned.reduce((sum, row) => sum + row.percentage, 0) > 100) {
      showToast('Total commission percentage cannot exceed 100', 'error');
      return;
    }

    try {
      setSavingCommissionRecipients(true);
      const res = await api.put(`/admin/users/${selectedUser.id}/commission-recipients`, { recipients: cleaned });
      const saved = res.data.commissionRecipients || [];
      setCommissionRecipients(saved);
      setCommissionDraft(saved.map(r => ({ userId: r.userId, percentage: r.percentage })));
      showToast('Commission recipients saved');
      fetchUsers();
    } catch (err) {
      showToast(err.response?.data?.error || 'Failed to save commission recipients', 'error');
    } finally {
      setSavingCommissionRecipients(false);
    }
  };

  const handleCreateUser = async () => {
    if (!createUserData.identifier || !createUserData.identifier.trim()) {
      showToast('Email/Identifier is required', 'error');
      return;
    }
    // Email validation
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(createUserData.identifier.trim())) {
      showToast('Please enter a valid email address', 'error');
      return;
    }
    if (!createUserData.password || createUserData.password.length < 6) {
      showToast('Password must be at least 6 characters', 'error');
      return;
    }
    if (createUserData.password !== createUserData.confirmPassword) {
      showToast('Passwords do not match', 'error');
      return;
    }
    try {
      setSaving(true);
      // Don't send confirmPassword to backend
      const { confirmPassword, ...userData } = createUserData;
      await api.post('/admin/users', userData);
      setShowCreateUserModal(false);
      setCreateUserData({ identifier: '', password: '', confirmPassword: '', role: 'CLIENT', status: 'ACTIVE', name: '', phone: '', company: '' });
      showToast('User created successfully');
      fetchUsers();
    } catch (err) {
      showToast(err.response?.data?.error || 'Failed to create user', 'error');
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div style={{ minHeight: '100vh', backgroundColor: '#f9fafb' }}>
        <Header />
        <div style={{ maxWidth: '1280px', margin: '0 auto', padding: '24px 16px' }}>
          <div style={{ animation: 'pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite', backgroundColor: '#fff', borderRadius: '24px', padding: '32px', textAlign: 'center' }}>
            <div style={{ width: '80px', height: '80px', backgroundColor: '#e5e7eb', borderRadius: '50%', margin: '0 auto 16px' }} />
            <div style={{ width: '160px', height: '24px', backgroundColor: '#e5e7eb', borderRadius: '8px', margin: '0 auto 8px' }} />
            <div style={{ width: '240px', height: '16px', backgroundColor: '#e5e7eb', borderRadius: '8px', margin: '0 auto' }} />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div style={{ minHeight: '100vh', backgroundColor: '#f9fafb' }}>
      <Header />
      
      <div style={{ maxWidth: '1280px', margin: '0 auto', padding: '24px 16px' }}>
        {/* Navigation Tabs */}
        <div style={{ display: 'flex', gap: '16px', marginBottom: '24px', borderBottom: '1px solid #e5e7eb', paddingBottom: '16px' }}>
          <button
            onClick={() => { setActiveView('myProfile'); setSelectedUser(null); }}
            style={{ 
              padding: '12px 24px', 
              borderRadius: '16px', 
              fontWeight: '600', 
              transition: 'all 0.2s',
              backgroundColor: activeView === 'myProfile' ? '#6366f1' : '#fff',
              color: activeView === 'myProfile' ? '#fff' : '#4b5563',
              boxShadow: activeView === 'myProfile' ? '0 10px 15px -3px rgba(99, 102, 241, 0.3)' : 'none',
              border: 'none',
              cursor: 'pointer'
            }}
          >
            👤 My Profile
          </button>
          <button
            onClick={() => setActiveView('userManager')}
            style={{ 
              padding: '12px 24px', 
              borderRadius: '16px', 
              fontWeight: '600', 
              transition: 'all 0.2s',
              backgroundColor: activeView === 'userManager' ? '#6366f1' : '#fff',
              color: activeView === 'userManager' ? '#fff' : '#4b5563',
              boxShadow: activeView === 'userManager' ? '0 10px 15px -3px rgba(99, 102, 241, 0.3)' : 'none',
              border: 'none',
              cursor: 'pointer'
            }}
          >
            👥 User Manager
          </button>
        </div>

        {/* MY PROFILE VIEW - PREMIUM DESIGN */}
        {activeView === 'myProfile' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '24px' }}>
            {/* SECTION 1: HERO PROFILE CARD */}
            <div style={{ 
              position: 'relative', overflow: 'hidden', borderRadius: '24px',
              background: 'linear-gradient(135deg, #6366f1 0%, #8b5cf6 50%, #7c3aed 100%)',
              boxShadow: '0 25px 50px -12px rgba(99, 102, 241, 0.4)',
              padding: '40px'
            }}>
              {/* Decorative circles */}
              <div style={{ position: 'absolute', top: '-100px', right: '-100px', width: '300px', height: '300px', borderRadius: '50%', background: 'rgba(255,255,255,0.1)' }} />
              <div style={{ position: 'absolute', bottom: '-50px', left: '-50px', width: '200px', height: '200px', borderRadius: '50%', background: 'rgba(255,255,255,0.05)' }} />
              
              <div style={{ position: 'relative', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '24px' }}>
                {/* Avatar */}
                <div style={{ position: 'relative' }}>
                  {profileForm.avatarUrl || adminProfile?.avatarUrl ? (
                    <img 
                      src={profileForm.avatarUrl || adminProfile?.avatarUrl} 
                      alt="Avatar"
                      style={{ width: '120px', height: '120px', borderRadius: '24px', objectFit: 'cover', border: '4px solid rgba(255,255,255,0.3)', boxShadow: '0 20px 40px rgba(0,0,0,0.3)' }}
                    />
                  ) : (
                    <div style={{ 
                      width: '120px', height: '120px', borderRadius: '24px', 
                      background: 'rgba(255,255,255,0.2)', backdropFilter: 'blur(10px)',
                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                      border: '4px solid rgba(255,255,255,0.3)', boxShadow: '0 20px 40px rgba(0,0,0,0.3)'
                    }}>
                      <span style={{ fontSize: '48px', fontWeight: 'bold', color: '#fff' }}>
                        {adminProfile?.name?.charAt(0) || adminProfile?.identifier?.charAt(0) || 'A'}
                      </span>
                    </div>
                  )}
                  <div style={{ 
                    position: 'absolute', bottom: '-8px', right: '-8px',
                    width: '36px', height: '36px', borderRadius: '12px',
                    background: '#22c55e', display: 'flex', alignItems: 'center', justifyContent: 'center',
                    border: '3px solid #fff', boxShadow: '0 4px 12px rgba(34, 197, 94, 0.4)'
                  }}>
                    <span style={{ color: '#fff', fontSize: '16px' }}>✓</span>
                  </div>
                </div>
                
                {/* Profile Info */}
                <div style={{ textAlign: 'center', color: '#fff' }}>
                  <div style={{ display: 'flex', gap: '12px', justifyContent: 'center', marginBottom: '16px', flexWrap: 'wrap' }}>
                    <span style={{ padding: '8px 16px', borderRadius: '20px', background: 'rgba(255,255,255,0.2)', fontSize: '13px', fontWeight: '700' }}>👑 ADMIN</span>
                    <span style={{ padding: '8px 16px', borderRadius: '20px', background: 'rgba(34, 197, 94, 0.3)', color: '#86efac', fontSize: '13px', fontWeight: '600', display: 'flex', alignItems: 'center', gap: '6px' }}>
                      <span style={{ width: '8px', height: '8px', borderRadius: '50%', background: '#4ade80' }}></span>
                      Active
                    </span>
                  </div>
                  <h1 style={{ fontSize: '32px', fontWeight: '800', margin: '0 0 8px 0' }}>
                    {adminProfile?.name || adminProfile?.identifier?.split('@')[0] || 'Administrator'}
                  </h1>
                  <p style={{ fontSize: '16px', color: 'rgba(255,255,255,0.7)', margin: '0 0 16px 0' }}>{adminProfile?.identifier}</p>
                  <p style={{ fontSize: '14px', color: 'rgba(255,255,255,0.5)' }}>
                    📅 Member since {adminProfile?.createdAt ? new Date(adminProfile.createdAt).toLocaleDateString('en-US', { month: 'short', year: 'numeric' }) : 'N/A'}
                  </p>
                </div>
                
                {/* Actions */}
                <div style={{ display: 'flex', gap: '12px' }}>
                  {!editMode ? (
                    <button
                      onClick={() => setEditMode(true)}
                      style={{ 
                        padding: '14px 28px', background: '#fff', color: '#6366f1',
                        borderRadius: '16px', fontWeight: '700', fontSize: '15px',
                        border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '8px',
                        boxShadow: '0 10px 30px rgba(0,0,0,0.2)'
                      }}
                    >
                      ✏️ Edit Profile
                    </button>
                  ) : (
                    <>
                      <button onClick={() => setEditMode(false)} style={{ padding: '14px 24px', background: 'rgba(255,255,255,0.2)', color: '#fff', borderRadius: '16px', fontWeight: '600', border: 'none', cursor: 'pointer' }}>Cancel</button>
                      <button onClick={handleSaveProfile} disabled={saving} style={{ padding: '14px 28px', background: '#fff', color: '#6366f1', borderRadius: '16px', fontWeight: '700', border: 'none', cursor: 'pointer', opacity: saving ? 0.5 : 1 }}>
                        {saving ? 'Saving...' : '✓ Save'}
                      </button>
                    </>
                  )}
                </div>
              </div>
            </div>

            {/* Edit Form - Only show when editing */}
            {editMode && (
              <div style={{ background: '#fff', borderRadius: '20px', padding: '28px', boxShadow: '0 4px 24px rgba(0,0,0,0.06)', border: '1px solid #f1f5f9' }}>
                <h3 style={{ fontSize: '18px', fontWeight: '700', color: '#0f172a', marginBottom: '20px', display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <span>✏️</span> Edit Profile
                </h3>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '20px' }}>
                  <div>
                    <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#475569', marginBottom: '8px' }}>Display Name</label>
                    <input type="text" value={profileForm.name} onChange={e => setProfileForm({...profileForm, name: e.target.value})} placeholder="Your display name" style={{ width: '100%', padding: '14px 16px', borderRadius: '12px', border: '2px solid #e2e8f0', fontSize: '15px', outline: 'none', transition: 'border-color 0.2s' }} />
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#475569', marginBottom: '8px' }}>Avatar URL</label>
                    <input type="url" value={profileForm.avatarUrl} onChange={e => setProfileForm({...profileForm, avatarUrl: e.target.value})} placeholder="https://example.com/avatar.jpg" style={{ width: '100%', padding: '14px 16px', borderRadius: '12px', border: '2px solid #e2e8f0', fontSize: '15px', outline: 'none' }} />
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#475569', marginBottom: '8px' }}>Phone</label>
                    <input type="tel" value={profileForm.phone} onChange={e => setProfileForm({...profileForm, phone: e.target.value})} placeholder="+1 234 567 8900" style={{ width: '100%', padding: '14px 16px', borderRadius: '12px', border: '2px solid #e2e8f0', fontSize: '15px', outline: 'none' }} />
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#475569', marginBottom: '8px' }}>Designation / Title</label>
                    <input type="text" value={profileForm.designation} onChange={e => setProfileForm({...profileForm, designation: e.target.value})} placeholder="e.g., Founder, Manager" style={{ width: '100%', padding: '14px 16px', borderRadius: '12px', border: '2px solid #e2e8f0', fontSize: '15px', outline: 'none' }} />
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#475569', marginBottom: '8px' }}>Company / Brand</label>
                    <input type="text" value={profileForm.company} onChange={e => setProfileForm({...profileForm, company: e.target.value})} placeholder="Your company name" style={{ width: '100%', padding: '14px 16px', borderRadius: '12px', border: '2px solid #e2e8f0', fontSize: '15px', outline: 'none' }} />
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#475569', marginBottom: '8px' }}>Timezone</label>
                    <select value={profileForm.timezone} onChange={e => setProfileForm({...profileForm, timezone: e.target.value})} style={{ width: '100%', padding: '14px 16px', borderRadius: '12px', border: '2px solid #e2e8f0', fontSize: '15px', outline: 'none', background: '#fff' }}>
                      <option value="UTC">UTC</option>
                      <option value="America/New_York">Eastern Time (US)</option>
                      <option value="America/Los_Angeles">Pacific Time (US)</option>
                      <option value="Europe/London">London</option>
                      <option value="Asia/Dubai">Dubai</option>
                      <option value="Asia/Kolkata">India (IST)</option>
                      <option value="Asia/Singapore">Singapore</option>
                      <option value="Asia/Tokyo">Tokyo</option>
                    </select>
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#475569', marginBottom: '8px' }}>Language</label>
                    <select value={profileForm.language} onChange={e => setProfileForm({...profileForm, language: e.target.value})} style={{ width: '100%', padding: '14px 16px', borderRadius: '12px', border: '2px solid #e2e8f0', fontSize: '15px', outline: 'none', background: '#fff' }}>
                      <option value="en">English</option>
                      <option value="es">Español</option>
                      <option value="fr">Français</option>
                      <option value="de">Deutsch</option>
                      <option value="hi">Hindi</option>
                      <option value="ar">Arabic</option>
                    </select>
                  </div>
                </div>
              </div>
            )}

            {/* SECTION 2: BRAND SETTINGS CARD */}
            <div style={{ background: '#fff', borderRadius: '20px', boxShadow: '0 4px 24px rgba(0,0,0,0.06)', border: '1px solid #f1f5f9', overflow: 'hidden' }}>
              <div style={{ padding: '24px 28px', borderBottom: '1px solid #f1f5f9' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <h3 style={{ fontSize: '18px', fontWeight: '700', color: '#0f172a', display: 'flex', alignItems: 'center', gap: '12px', margin: 0 }}>
                    <div style={{ width: '44px', height: '44px', borderRadius: '14px', background: 'linear-gradient(135deg, #ec4899 0%, #f43f5e 100%)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                      <span style={{ fontSize: '20px' }}>🎨</span>
                    </div>
                    Brand Settings
                  </h3>
                  {!editMode && (
                    <button onClick={() => setEditMode(true)} style={{ padding: '10px 18px', color: '#6366f1', fontWeight: '600', background: 'transparent', border: 'none', borderRadius: '12px', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '8px' }}>
                      ✏️ Edit
                    </button>
                  )}
                </div>
              </div>
              
              <div style={{ padding: '28px' }}>
                {editMode ? (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '32px' }}>
                    {/* Form Fields */}
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
                      <div>
                        <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#475569', marginBottom: '8px' }}>App Name</label>
                        <input type="text" value={profileForm.appName} onChange={e => setProfileForm({...profileForm, appName: e.target.value})} placeholder="Go Viral Ads" style={{ width: '100%', padding: '14px 16px', borderRadius: '12px', border: '2px solid #e2e8f0', fontSize: '15px', outline: 'none' }} />
                      </div>
                      <div>
                        <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#475569', marginBottom: '8px' }}>Logo URL</label>
                        <input type="url" value={profileForm.logoUrl} onChange={e => setProfileForm({...profileForm, logoUrl: e.target.value})} placeholder="https://example.com/logo.gif" style={{ width: '100%', padding: '14px 16px', borderRadius: '12px', border: '2px solid #e2e8f0', fontSize: '15px', outline: 'none' }} />
                        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '12px', marginTop: '10px' }}>
                          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '10px 16px', background: uploadingLogo ? '#a5b4fc' : '#6366f1', color: '#fff', borderRadius: '10px', fontWeight: '600', fontSize: '13px', cursor: uploadingLogo ? 'not-allowed' : 'pointer' }}>
                            {uploadingLogo ? 'Uploading…' : '⬆ Upload Logo'}
                            <input type="file" accept="image/gif,image/png,image/jpeg,image/webp" onChange={handleLogoFileUpload} disabled={uploadingLogo} style={{ display: 'none' }} />
                          </label>
                          <span style={{ fontSize: '12px', color: '#94a3b8' }}>GIF, PNG, JPG or WebP · animated GIFs stay animated · max 5MB</span>
                        </div>
                        {logoError && <p style={{ fontSize: '12px', color: '#dc2626', margin: '8px 0 0' }}>{logoError}</p>}
                      </div>
                      <div>
                        <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#475569', marginBottom: '8px' }}>Tagline</label>
                        <input type="text" value={profileForm.tagline} onChange={e => setProfileForm({...profileForm, tagline: e.target.value})} placeholder="Your productivity partner" style={{ width: '100%', padding: '14px 16px', borderRadius: '12px', border: '2px solid #e2e8f0', fontSize: '15px', outline: 'none' }} />
                      </div>
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px' }}>
                        <div>
                          <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#475569', marginBottom: '8px' }}>Primary Color</label>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '10px', borderRadius: '12px', border: '2px solid #e2e8f0', background: '#f8fafc' }}>
                            <input type="color" value={profileForm.accentColor} onChange={e => setProfileForm({...profileForm, accentColor: e.target.value})} style={{ width: '44px', height: '36px', borderRadius: '8px', border: 'none', cursor: 'pointer' }} />
                            <input type="text" value={profileForm.accentColor} onChange={e => setProfileForm({...profileForm, accentColor: e.target.value})} style={{ flex: 1, padding: '8px 10px', borderRadius: '8px', border: '1px solid #e2e8f0', outline: 'none', fontFamily: 'monospace', fontSize: '13px', background: '#fff' }} />
                          </div>
                        </div>
                        <div>
                          <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#475569', marginBottom: '8px' }}>Secondary Color</label>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '10px', borderRadius: '12px', border: '2px solid #e2e8f0', background: '#f8fafc' }}>
                            <input type="color" value={profileForm.secondaryColor} onChange={e => setProfileForm({...profileForm, secondaryColor: e.target.value})} style={{ width: '44px', height: '36px', borderRadius: '8px', border: 'none', cursor: 'pointer' }} />
                            <input type="text" value={profileForm.secondaryColor} onChange={e => setProfileForm({...profileForm, secondaryColor: e.target.value})} style={{ flex: 1, padding: '8px 10px', borderRadius: '8px', border: '1px solid #e2e8f0', outline: 'none', fontFamily: 'monospace', fontSize: '13px', background: '#fff' }} />
                          </div>
                        </div>
                      </div>
                    </div>
                    
                    {/* Live Preview */}
                    <div style={{ background: '#f8fafc', borderRadius: '16px', padding: '24px', border: '2px dashed #e2e8f0' }}>
                      <p style={{ fontSize: '11px', color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '0.05em', fontWeight: '600', marginBottom: '16px' }}>Live Preview</p>
                      <div style={{ background: '#fff', borderRadius: '16px', boxShadow: '0 4px 16px rgba(0,0,0,0.08)', padding: '20px', border: '1px solid #f1f5f9' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '14px', marginBottom: '16px' }}>
                          {profileForm.logoUrl ? (
                            <img src={profileForm.logoUrl} alt="Logo" style={{ width: '48px', height: '48px', borderRadius: '14px', objectFit: 'cover' }} />
                          ) : (
                            <div style={{ width: '48px', height: '48px', borderRadius: '14px', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontWeight: '700', fontSize: '18px', background: `linear-gradient(135deg, ${profileForm.accentColor}, ${profileForm.secondaryColor})` }}>
                              {profileForm.appName?.charAt(0) || 'T'}
                            </div>
                          )}
                          <div>
                            <p style={{ fontWeight: '700', color: '#0f172a', fontSize: '15px', margin: 0 }}>{profileForm.appName || 'Go Viral Ads'}</p>
                            <p style={{ fontSize: '13px', color: '#64748b', margin: '4px 0 0' }}>{profileForm.tagline || 'Your productivity partner'}</p>
                          </div>
                        </div>
                        <div style={{ display: 'flex', gap: '10px' }}>
                          <button style={{ padding: '10px 18px', borderRadius: '10px', color: '#fff', fontSize: '13px', fontWeight: '600', border: 'none', backgroundColor: profileForm.accentColor }}>Primary</button>
                          <button style={{ padding: '10px 18px', borderRadius: '10px', color: '#fff', fontSize: '13px', fontWeight: '600', border: 'none', backgroundColor: profileForm.secondaryColor }}>Secondary</button>
                        </div>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '32px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
                      {profileForm.logoUrl ? (
                        <img src={profileForm.logoUrl} alt="Logo" style={{ width: '64px', height: '64px', borderRadius: '18px', objectFit: 'cover', boxShadow: '0 8px 24px rgba(0,0,0,0.1)', border: '3px solid #f1f5f9' }} />
                      ) : (
                        <div style={{ width: '64px', height: '64px', borderRadius: '18px', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontWeight: '800', fontSize: '24px', boxShadow: '0 8px 24px rgba(0,0,0,0.15)', background: `linear-gradient(135deg, ${profileForm.accentColor}, ${profileForm.secondaryColor})` }}>
                          {profileForm.appName?.charAt(0) || 'T'}
                        </div>
                      )}
                      <div>
                        <p style={{ fontWeight: '700', fontSize: '20px', color: '#0f172a', margin: 0 }}>{profileForm.appName || 'Go Viral Ads'}</p>
                        {profileForm.tagline && <p style={{ color: '#64748b', fontSize: '14px', margin: '4px 0 0' }}>{profileForm.tagline}</p>}
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '20px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <div style={{ width: '32px', height: '32px', borderRadius: '10px', boxShadow: '0 4px 12px rgba(0,0,0,0.15)', backgroundColor: profileForm.accentColor }} />
                        <span style={{ fontSize: '13px', color: '#64748b', fontWeight: '500' }}>Primary</span>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <div style={{ width: '32px', height: '32px', borderRadius: '10px', boxShadow: '0 4px 12px rgba(0,0,0,0.15)', backgroundColor: profileForm.secondaryColor }} />
                        <span style={{ fontSize: '13px', color: '#64748b', fontWeight: '500' }}>Secondary</span>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* SECTION 3: SYSTEM STATS - ALWAYS VISIBLE */}
            <div style={{ background: '#fff', borderRadius: '20px', padding: '28px', boxShadow: '0 4px 24px rgba(0,0,0,0.06)', border: '1px solid #f1f5f9' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '24px' }}>
                <h3 style={{ fontSize: '18px', fontWeight: '700', color: '#0f172a', display: 'flex', alignItems: 'center', gap: '12px', margin: 0 }}>
                  <div style={{ width: '44px', height: '44px', borderRadius: '14px', background: 'linear-gradient(135deg, #6366f1 0%, #8b5cf6 100%)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    <span style={{ fontSize: '20px' }}>📊</span>
                  </div>
                  System Overview
                </h3>
                <span style={{ fontSize: '12px', color: '#94a3b8', fontWeight: '500' }}>Real-time stats</span>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '16px' }}>
                <div style={{ position: 'relative', overflow: 'hidden', borderRadius: '16px', padding: '20px', background: 'linear-gradient(135deg, #6366f1 0%, #4f46e5 100%)', color: '#fff' }}>
                  <div style={{ position: 'absolute', top: '-30px', right: '-30px', width: '80px', height: '80px', background: 'rgba(255,255,255,0.1)', borderRadius: '50%' }} />
                  <div style={{ position: 'relative' }}>
                    <p style={{ fontSize: '13px', color: 'rgba(255,255,255,0.7)', fontWeight: '500', margin: '0 0 4px' }}>👥 Total Users</p>
                    <p style={{ fontSize: '28px', fontWeight: '800', margin: 0 }}>{adminStats?.totalUsers || 0}</p>
                  </div>
                </div>
                <div style={{ position: 'relative', overflow: 'hidden', borderRadius: '16px', padding: '20px', background: 'linear-gradient(135deg, #22c55e 0%, #16a34a 100%)', color: '#fff' }}>
                  <div style={{ position: 'absolute', top: '-30px', right: '-30px', width: '80px', height: '80px', background: 'rgba(255,255,255,0.1)', borderRadius: '50%' }} />
                  <div style={{ position: 'relative' }}>
                    <p style={{ fontSize: '13px', color: 'rgba(255,255,255,0.7)', fontWeight: '500', margin: '0 0 4px' }}>✅ Active Users</p>
                    <p style={{ fontSize: '28px', fontWeight: '800', margin: 0 }}>{adminStats?.activeUsers || 0}</p>
                  </div>
                </div>
                <div style={{ position: 'relative', overflow: 'hidden', borderRadius: '16px', padding: '20px', background: 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)', color: '#fff' }}>
                  <div style={{ position: 'absolute', top: '-30px', right: '-30px', width: '80px', height: '80px', background: 'rgba(255,255,255,0.1)', borderRadius: '50%' }} />
                  <div style={{ position: 'relative' }}>
                    <p style={{ fontSize: '13px', color: 'rgba(255,255,255,0.7)', fontWeight: '500', margin: '0 0 4px' }}>📋 Total Tasks</p>
                    <p style={{ fontSize: '28px', fontWeight: '800', margin: 0 }}>{adminStats?.totalTasks || 0}</p>
                  </div>
                </div>
                <div style={{ position: 'relative', overflow: 'hidden', borderRadius: '16px', padding: '20px', background: 'linear-gradient(135deg, #f59e0b 0%, #d97706 100%)', color: '#fff' }}>
                  <div style={{ position: 'absolute', top: '-30px', right: '-30px', width: '80px', height: '80px', background: 'rgba(255,255,255,0.1)', borderRadius: '50%' }} />
                  <div style={{ position: 'relative' }}>
                    <p style={{ fontSize: '13px', color: 'rgba(255,255,255,0.7)', fontWeight: '500', margin: '0 0 4px' }}>⏳ Pending</p>
                    <p style={{ fontSize: '28px', fontWeight: '800', margin: 0 }}>{adminStats?.pendingTasks || 0}</p>
                  </div>
                </div>
                <div style={{ position: 'relative', overflow: 'hidden', borderRadius: '16px', padding: '20px', background: 'linear-gradient(135deg, #8b5cf6 0%, #7c3aed 100%)', color: '#fff' }}>
                  <div style={{ position: 'absolute', top: '-30px', right: '-30px', width: '80px', height: '80px', background: 'rgba(255,255,255,0.1)', borderRadius: '50%' }} />
                  <div style={{ position: 'relative' }}>
                    <p style={{ fontSize: '13px', color: 'rgba(255,255,255,0.7)', fontWeight: '500', margin: '0 0 4px' }}>📦 Total Plans</p>
                    <p style={{ fontSize: '28px', fontWeight: '800', margin: 0 }}>{adminStats?.totalPlans || 0}</p>
                  </div>
                </div>
              </div>
            </div>

            {/* SECTION 4: ACCOUNT INFO CARD */}
            <div style={{ background: '#fff', borderRadius: '20px', boxShadow: '0 4px 24px rgba(0,0,0,0.06)', border: '1px solid #f1f5f9', overflow: 'hidden' }}>
              <div style={{ padding: '24px 28px', borderBottom: '1px solid #f1f5f9' }}>
                <h3 style={{ fontSize: '18px', fontWeight: '700', color: '#0f172a', display: 'flex', alignItems: 'center', gap: '12px', margin: 0 }}>
                  <div style={{ width: '44px', height: '44px', borderRadius: '14px', background: 'linear-gradient(135deg, #3b82f6 0%, #06b6d4 100%)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    <span style={{ fontSize: '20px' }}>👤</span>
                  </div>
                  Account Information
                </h3>
              </div>
              <div style={{ padding: '28px' }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '20px' }}>
                  <div style={{ padding: '18px', borderRadius: '14px', background: '#f8fafc', border: '1px solid #f1f5f9' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
                      <span style={{ fontSize: '14px' }}>📧</span>
                      <span style={{ fontSize: '13px', color: '#64748b', fontWeight: '500' }}>Email / Username</span>
                    </div>
                    <p style={{ color: '#0f172a', fontWeight: '600', fontSize: '15px', margin: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{adminProfile?.identifier}</p>
                  </div>
                  <div style={{ padding: '18px', borderRadius: '14px', background: 'linear-gradient(135deg, #eef2ff 0%, #e0e7ff 100%)', border: '1px solid #c7d2fe' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
                      <span style={{ fontSize: '14px' }}>👑</span>
                      <span style={{ fontSize: '13px', color: '#6366f1', fontWeight: '500' }}>Role</span>
                    </div>
                    <p style={{ color: '#4338ca', fontWeight: '700', fontSize: '15px', margin: 0 }}>{adminProfile?.role}</p>
                  </div>
                  <div style={{ padding: '18px', borderRadius: '14px', background: 'linear-gradient(135deg, #ecfdf5 0%, #d1fae5 100%)', border: '1px solid #a7f3d0' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
                      <span style={{ width: '8px', height: '8px', borderRadius: '50%', background: '#22c55e', animation: 'pulse 2s infinite' }}></span>
                      <span style={{ fontSize: '13px', color: '#16a34a', fontWeight: '500' }}>Status</span>
                    </div>
                    <p style={{ color: '#15803d', fontWeight: '700', fontSize: '15px', margin: 0 }}>{adminProfile?.status}</p>
                  </div>
                  <div style={{ padding: '18px', borderRadius: '14px', background: '#f8fafc', border: '1px solid #f1f5f9' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
                      <span style={{ fontSize: '14px' }}>📅</span>
                      <span style={{ fontSize: '13px', color: '#64748b', fontWeight: '500' }}>Member Since</span>
                    </div>
                    <p style={{ color: '#0f172a', fontWeight: '600', fontSize: '15px', margin: 0 }}>
                      {adminProfile?.createdAt ? new Date(adminProfile.createdAt).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' }) : 'N/A'}
                    </p>
                  </div>
                </div>
              </div>
            </div>

            {/* SECTION 6: PERMISSIONS CARD */}
            <div style={{ background: '#fff', borderRadius: '20px', boxShadow: '0 4px 24px rgba(0,0,0,0.06)', border: '1px solid #f1f5f9', overflow: 'hidden' }}>
              <div style={{ padding: '24px 28px', borderBottom: '1px solid #f1f5f9' }}>
                <h3 style={{ fontSize: '18px', fontWeight: '700', color: '#0f172a', display: 'flex', alignItems: 'center', gap: '12px', margin: 0 }}>
                  <div style={{ width: '44px', height: '44px', borderRadius: '14px', background: 'linear-gradient(135deg, #f59e0b 0%, #ea580c 100%)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    <span style={{ fontSize: '20px' }}>🛡️</span>
                  </div>
                  Permissions & Access
                </h3>
              </div>
              <div style={{ padding: '28px' }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '16px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '14px', padding: '18px', borderRadius: '14px', background: 'linear-gradient(135deg, #eef2ff 0%, #e0e7ff 100%)', border: '1px solid #c7d2fe' }}>
                    <div style={{ width: '44px', height: '44px', borderRadius: '12px', background: '#c7d2fe', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                      <span style={{ fontSize: '18px' }}>✅</span>
                    </div>
                    <div>
                      <p style={{ fontWeight: '600', color: '#0f172a', fontSize: '15px', margin: '0 0 2px' }}>Full Access</p>
                      <p style={{ fontSize: '12px', color: '#64748b', margin: 0 }}>All system features</p>
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '14px', padding: '18px', borderRadius: '14px', background: 'linear-gradient(135deg, #ecfdf5 0%, #d1fae5 100%)', border: '1px solid #a7f3d0' }}>
                    <div style={{ width: '44px', height: '44px', borderRadius: '12px', background: '#a7f3d0', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                      <span style={{ fontSize: '18px' }}>👥</span>
                    </div>
                    <div>
                      <p style={{ fontWeight: '600', color: '#0f172a', fontSize: '15px', margin: '0 0 2px' }}>User Management</p>
                      <p style={{ fontSize: '12px', color: '#64748b', margin: 0 }}>Create, edit, suspend</p>
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '14px', padding: '18px', borderRadius: '14px', background: 'linear-gradient(135deg, #faf5ff 0%, #ede9fe 100%)', border: '1px solid #ddd6fe' }}>
                    <div style={{ width: '44px', height: '44px', borderRadius: '12px', background: '#ddd6fe', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                      <span style={{ fontSize: '18px' }}>📝</span>
                    </div>
                    <div>
                      <p style={{ fontWeight: '600', color: '#0f172a', fontSize: '15px', margin: '0 0 2px' }}>Content Management</p>
                      <p style={{ fontSize: '12px', color: '#64748b', margin: 0 }}>Tasks, plans, notices</p>
                    </div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '14px', padding: '18px', borderRadius: '14px', background: 'linear-gradient(135deg, #fffbeb 0%, #fef3c7 100%)', border: '1px solid #fde68a' }}>
                    <div style={{ width: '44px', height: '44px', borderRadius: '12px', background: '#fde68a', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                      <span style={{ fontSize: '18px' }}>💰</span>
                    </div>
                    <div>
                      <p style={{ fontWeight: '600', color: '#0f172a', fontSize: '15px', margin: '0 0 2px' }}>Credits Management</p>
                      <p style={{ fontSize: '12px', color: '#64748b', margin: 0 }}>Credits, transactions</p>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {/* SECTION 5: SECURITY CARD */}
            <div style={{ background: '#fff', borderRadius: '20px', boxShadow: '0 4px 24px rgba(0,0,0,0.06)', border: '1px solid #f1f5f9', overflow: 'hidden' }}>
              <div style={{ padding: '24px 28px', borderBottom: '1px solid #f1f5f9' }}>
                <h3 style={{ fontSize: '18px', fontWeight: '700', color: '#0f172a', display: 'flex', alignItems: 'center', gap: '12px', margin: 0 }}>
                  <div style={{ width: '44px', height: '44px', borderRadius: '14px', background: 'linear-gradient(135deg, #ef4444 0%, #ec4899 100%)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    <span style={{ fontSize: '20px' }}>🔒</span>
                  </div>
                  Security
                </h3>
              </div>
              <div style={{ padding: '28px' }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '32px' }}>
                  {/* Change Password */}
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                    <h4 style={{ fontWeight: '600', color: '#0f172a', fontSize: '15px', display: 'flex', alignItems: 'center', gap: '8px', margin: 0 }}>
                      🔑 Change Password
                    </h4>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                      <div>
                        <label style={{ display: 'block', fontSize: '13px', fontWeight: '500', color: '#475569', marginBottom: '6px' }}>Current Password</label>
                        <input type="password" value={passwordData.currentPassword} onChange={e => setPasswordData({...passwordData, currentPassword: e.target.value})} placeholder="••••••••" style={{ width: '100%', padding: '14px 16px', borderRadius: '12px', border: '2px solid #e2e8f0', fontSize: '15px', outline: 'none' }} />
                      </div>
                      <div>
                        <label style={{ display: 'block', fontSize: '13px', fontWeight: '500', color: '#475569', marginBottom: '6px' }}>New Password</label>
                        <input type="password" value={passwordData.newPassword} onChange={e => setPasswordData({...passwordData, newPassword: e.target.value})} placeholder="••••••••" style={{ width: '100%', padding: '14px 16px', borderRadius: '12px', border: '2px solid #e2e8f0', fontSize: '15px', outline: 'none' }} />
                      </div>
                      <div>
                        <label style={{ display: 'block', fontSize: '13px', fontWeight: '500', color: '#475569', marginBottom: '6px' }}>Confirm New Password</label>
                        <input type="password" value={passwordData.confirmPassword} onChange={e => setPasswordData({...passwordData, confirmPassword: e.target.value})} placeholder="••••••••" style={{ width: '100%', padding: '14px 16px', borderRadius: '12px', border: '2px solid #e2e8f0', fontSize: '15px', outline: 'none' }} />
                      </div>
                    </div>
                    {passwordError && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '14px', borderRadius: '12px', background: '#fef2f2', border: '1px solid #fecaca' }}>
                        <span style={{ fontSize: '16px' }}>⚠️</span>
                        <p style={{ color: '#dc2626', fontSize: '14px', fontWeight: '500', margin: 0 }}>{passwordError}</p>
                      </div>
                    )}
                    {passwordSuccess && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '14px', borderRadius: '12px', background: '#ecfdf5', border: '1px solid #a7f3d0' }}>
                        <span style={{ fontSize: '16px' }}>✅</span>
                        <p style={{ color: '#16a34a', fontSize: '14px', fontWeight: '500', margin: 0 }}>{passwordSuccess}</p>
                      </div>
                    )}
                    <button onClick={handleChangePassword} disabled={saving} style={{ width: '100%', padding: '16px', background: 'linear-gradient(135deg, #6366f1 0%, #8b5cf6 100%)', color: '#fff', borderRadius: '14px', fontWeight: '600', fontSize: '15px', border: 'none', cursor: saving ? 'not-allowed' : 'pointer', opacity: saving ? 0.6 : 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '10px', boxShadow: '0 8px 24px rgba(99, 102, 241, 0.35)' }}>
                      {saving ? '⏳ Updating...' : '🔒 Update Password'}
                    </button>
                  </div>
                  
                  {/* Session & Logout */}
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                    <h4 style={{ fontWeight: '600', color: '#0f172a', fontSize: '15px', display: 'flex', alignItems: 'center', gap: '8px', margin: 0 }}>
                      💻 Session Management
                    </h4>
                    
                    {/* Push Notifications Toggle */}
                    <div style={{ padding: '20px', borderRadius: '14px', background: pushEnabled ? '#f0fdf4' : '#f8fafc', border: pushEnabled ? '2px solid #86efac' : '1px solid #f1f5f9' }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
                          <div style={{ width: '44px', height: '44px', borderRadius: '12px', background: pushEnabled ? '#dcfce7' : '#f1f5f9', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                            <span style={{ fontSize: '20px' }}>{pushEnabled ? '🔔' : '🔕'}</span>
                          </div>
                          <div>
                            <p style={{ fontWeight: '600', color: '#0f172a', fontSize: '15px', margin: '0 0 2px' }}>Push Notifications</p>
                            <p style={{ fontSize: '12px', color: pushEnabled ? '#16a34a' : '#64748b', fontWeight: '500', margin: 0 }}>
                              {pushEnabled ? 'Enabled' : 'Disabled'}
                            </p>
                            {Notification.permission === 'denied' && (
                              <p style={{ fontSize: '11px', color: '#dc2626', margin: '4px 0 0 0' }}>⚠️ Blocked in browser</p>
                            )}
                          </div>
                        </div>
                        <label style={{ position: 'relative', display: 'inline-block', width: '52px', height: '30px' }}>
                          <input 
                            type="checkbox" 
                            checked={pushEnabled}
                            disabled={pushLoading || Notification.permission === 'denied'}
                            onChange={async (e) => {
                              setPushLoading(true);
                              try {
                                if (e.target.checked) {
                                  await enablePushNotifications();
                                  setPushEnabled(true);
                                  setToast({ show: true, message: 'Push notifications enabled!', type: 'success' });
                                } else {
                                  await disablePushNotifications();
                                  setPushEnabled(false);
                                  setToast({ show: true, message: 'Push notifications disabled', type: 'success' });
                                }
                              } catch (err) {
                                console.error('[Push] Toggle error:', err);
                                setPushEnabled(false);
                                setToast({ show: true, message: err.message || 'Failed to enable notifications', type: 'error' });
                              } finally {
                                setPushLoading(false);
                              }
                            }} 
                            style={{ opacity: 0, width: 0, height: 0 }} 
                          />
                          <span style={{ position: 'absolute', cursor: pushLoading || Notification.permission === 'denied' ? 'not-allowed' : 'pointer', inset: 0, backgroundColor: pushEnabled ? '#22c55e' : '#e2e8f0', borderRadius: '30px', transition: '0.3s', opacity: pushLoading ? 0.5 : 1 }}>
                            <span style={{ position: 'absolute', height: '24px', width: '24px', left: pushEnabled ? '25px' : '3px', bottom: '3px', backgroundColor: '#fff', borderRadius: '50%', transition: '0.3s', boxShadow: '0 2px 4px rgba(0,0,0,0.1)' }} />
                          </span>
                        </label>
                      </div>
                      <p style={{ fontSize: '13px', color: '#64748b', margin: '12px 0 0', lineHeight: 1.5 }}>Get instant notifications when clients send messages.</p>
                    </div>
                    
                    <div style={{ padding: '20px', borderRadius: '14px', background: '#f8fafc', border: '1px solid #f1f5f9' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '14px', marginBottom: '14px' }}>
                        <div style={{ width: '44px', height: '44px', borderRadius: '12px', background: '#d1fae5', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                          <span style={{ fontSize: '20px' }}>🟢</span>
                        </div>
                        <div>
                          <p style={{ fontWeight: '600', color: '#0f172a', fontSize: '15px', margin: '0 0 2px' }}>Current Session</p>
                          <p style={{ fontSize: '12px', color: '#16a34a', fontWeight: '500', margin: 0 }}>Active now</p>
                        </div>
                      </div>
                      <p style={{ fontSize: '13px', color: '#64748b', margin: 0, lineHeight: 1.5 }}>You are currently logged in on this device. Clicking logout will end your session.</p>
                    </div>
                    
                    <button onClick={handleLogout} style={{ width: '100%', padding: '18px', background: 'linear-gradient(135deg, #fef2f2 0%, #fce7f3 100%)', color: '#dc2626', borderRadius: '14px', border: '2px solid #fecaca', fontWeight: '600', fontSize: '15px', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '10px' }}>
                      🚪 Sign Out of Account
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* USER MANAGER VIEW */}
        {activeView === 'userManager' && !selectedUser && (
          <div style={{ maxWidth: '1400px', margin: '0 auto' }}>
            {/* Header with Add User Button */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px' }}>
              <h2 style={{ fontSize: '24px', fontWeight: '700', color: '#0f172a', margin: 0 }}>User Management</h2>
              <button
                onClick={() => setShowCreateUserModal(true)}
                style={{ 
                  padding: '12px 24px', 
                  backgroundColor: '#6366f1', 
                  color: '#fff', 
                  fontSize: '14px', 
                  fontWeight: '600', 
                  borderRadius: '12px', 
                  border: 'none', 
                  cursor: 'pointer', 
                  display: 'flex', 
                  alignItems: 'center', 
                  gap: '8px',
                  boxShadow: '0 4px 12px rgba(99, 102, 241, 0.3)',
                  transition: 'all 0.2s'
                }}
                onMouseEnter={(e) => e.target.style.backgroundColor = '#4f46e5'}
                onMouseLeave={(e) => e.target.style.backgroundColor = '#6366f1'}
              >
                <span style={{ fontSize: '16px' }}>➕</span>
                Add User
              </button>
            </div>
            
            {/* Search & Filters */}
            <div style={{ backgroundColor: '#ffffff', borderRadius: '16px', padding: '24px', boxShadow: '0 1px 3px rgba(0,0,0,0.08)', border: '1px solid #e2e8f0', marginBottom: '24px' }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                <div style={{ flex: 1 }}>
                  <input
                    type="text"
                    placeholder="Search users..."
                    value={searchQuery}
                    onChange={e => setSearchQuery(e.target.value)}
                    style={{ width: '100%', padding: '14px 18px', borderRadius: '12px', border: '2px solid #e2e8f0', fontSize: '14px', outline: 'none', transition: 'all 0.2s' }}
                    onFocus={(e) => e.target.style.borderColor = '#6366f1'}
                    onBlur={(e) => e.target.style.borderColor = '#e2e8f0'}
                  />
                </div>
                <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
                  <select
                    value={statusFilter}
                    onChange={e => setStatusFilter(e.target.value)}
                    style={{ padding: '12px 16px', borderRadius: '12px', border: '2px solid #e2e8f0', backgroundColor: '#ffffff', fontSize: '14px', outline: 'none', cursor: 'pointer' }}
                  >
                    <option value="">All Status</option>
                    <option value="ACTIVE">Active</option>
                    <option value="SUSPENDED">Suspended</option>
                    <option value="DISABLED">Disabled</option>
                  </select>
                  <select
                    value={sortBy}
                    onChange={e => setSortBy(e.target.value)}
                    style={{ padding: '12px 16px', borderRadius: '12px', border: '2px solid #e2e8f0', backgroundColor: '#ffffff', fontSize: '14px', outline: 'none', cursor: 'pointer' }}
                  >
                    <option value="createdAt">Join Date</option>
                    <option value="lastActivityAt">Last Activity</option>
                    <option value="identifier">Name</option>
                  </select>
                  <button
                    onClick={() => setSortOrder(sortOrder === 'asc' ? 'desc' : 'asc')}
                    style={{ padding: '12px 20px', borderRadius: '12px', border: '2px solid #e2e8f0', backgroundColor: '#ffffff', fontSize: '14px', cursor: 'pointer', fontWeight: '600', transition: 'all 0.2s' }}
                    onMouseEnter={(e) => e.target.style.backgroundColor = '#f8fafc'}
                    onMouseLeave={(e) => e.target.style.backgroundColor = '#ffffff'}
                  >
                    {sortOrder === 'asc' ? '↑' : '↓'}
                  </button>
                </div>
              </div>
            </div>

            {/* Users Grid */}
            {usersLoading ? (
              <div style={{ backgroundColor: '#ffffff', borderRadius: '16px', padding: '48px', textAlign: 'center', boxShadow: '0 1px 3px rgba(0,0,0,0.08)' }}>
                <div style={{ width: '48px', height: '48px', border: '4px solid #e2e8f0', borderTop: '4px solid #6366f1', borderRadius: '50%', animation: 'spin 1s linear infinite', margin: '0 auto 16px' }}></div>
                <p style={{ color: '#64748b', fontSize: '14px' }}>Loading users...</p>
              </div>
            ) : users.length === 0 ? (
              <div style={{ backgroundColor: '#ffffff', borderRadius: '16px', padding: '48px', textAlign: 'center', boxShadow: '0 1px 3px rgba(0,0,0,0.08)' }}>
                <p style={{ color: '#64748b', fontSize: '14px' }}>No users found</p>
              </div>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(340px, 1fr))', gap: '20px' }}>
                {users.map(user => (
                  <div
                    key={user.id}
                    onClick={() => handleSelectUser(user)}
                    style={{ backgroundColor: '#ffffff', borderRadius: '20px', padding: '24px', boxShadow: '0 1px 3px rgba(0,0,0,0.08)', border: '1px solid #e2e8f0', cursor: 'pointer', transition: 'all 0.2s' }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.boxShadow = '0 8px 24px rgba(0,0,0,0.12)';
                      e.currentTarget.style.transform = 'translateY(-2px)';
                      e.currentTarget.style.borderColor = '#cbd5e1';
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.boxShadow = '0 1px 3px rgba(0,0,0,0.08)';
                      e.currentTarget.style.transform = 'translateY(0)';
                      e.currentTarget.style.borderColor = '#e2e8f0';
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'flex-start', gap: '16px', marginBottom: '20px', paddingBottom: '20px', borderBottom: '1px solid #f1f5f9' }}>
                      <div style={{ position: 'relative' }}>
                        {user.avatarUrl ? (
                          <img src={user.avatarUrl} alt="" style={{ width: '56px', height: '56px', borderRadius: '16px', objectFit: 'cover', border: '2px solid #e2e8f0' }} />
                        ) : (
                          <div style={{ width: '56px', height: '56px', borderRadius: '16px', background: 'linear-gradient(135deg, #6366f1 0%, #8b5cf6 100%)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, border: '2px solid #e2e8f0' }}>
                            <span style={{ color: '#ffffff', fontWeight: '700', fontSize: '20px' }}>
                              {user.name?.charAt(0) || user.identifier?.charAt(0) || 'U'}
                            </span>
                          </div>
                        )}
                        <div style={{ position: 'absolute', bottom: '-4px', right: '-4px', width: '22px', height: '22px', borderRadius: '6px', background: user.status === 'ACTIVE' ? '#22c55e' : user.status === 'SUSPENDED' ? '#f59e0b' : '#94a3b8', border: '3px solid #fff' }}></div>
                      </div>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <h3 style={{ fontSize: '16px', fontWeight: '700', color: '#0f172a', margin: '0 0 4px 0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {user.name || user.identifier}
                        </h3>
                        <p style={{ fontSize: '13px', color: '#64748b', margin: '0 0 10px 0', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{user.identifier}</p>
                        <span style={{
                          display: 'inline-block',
                          padding: '4px 10px',
                          borderRadius: '20px',
                          fontSize: '11px',
                          fontWeight: '600',
                          backgroundColor: user.status === 'ACTIVE' ? '#ecfdf5' : user.status === 'SUSPENDED' ? '#fffbeb' : '#f8fafc',
                          color: user.status === 'ACTIVE' ? '#16a34a' : user.status === 'SUSPENDED' ? '#f59e0b' : '#64748b',
                          border: `1px solid ${user.status === 'ACTIVE' ? '#a7f3d0' : user.status === 'SUSPENDED' ? '#fde68a' : '#e2e8f0'}`
                        }}>
                          {user.status}
                        </span>
                      </div>
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '12px' }}>
                      <div style={{ textAlign: 'center', padding: '12px', backgroundColor: '#f8fafc', borderRadius: '12px' }}>
                        <p style={{ fontSize: '20px', fontWeight: '800', color: '#22c55e', margin: '0 0 4px 0' }}>{user.walletBalance || 0}</p>
                        <p style={{ fontSize: '11px', fontWeight: '600', color: '#64748b', margin: 0, textTransform: 'uppercase', letterSpacing: '0.5px' }}>Balance</p>
                      </div>
                      <div style={{ textAlign: 'center', padding: '12px', backgroundColor: '#f8fafc', borderRadius: '12px' }}>
                        <p style={{ fontSize: '20px', fontWeight: '800', color: '#3b82f6', margin: '0 0 4px 0' }}>{user.activeTasks || 0}</p>
                        <p style={{ fontSize: '11px', fontWeight: '600', color: '#64748b', margin: 0, textTransform: 'uppercase', letterSpacing: '0.5px' }}>Active</p>
                      </div>
                      <div style={{ textAlign: 'center', padding: '12px', backgroundColor: '#f8fafc', borderRadius: '12px' }}>
                        <p style={{ fontSize: '20px', fontWeight: '800', color: '#0f172a', margin: '0 0 4px 0' }}>{user.totalTasks || 0}</p>
                        <p style={{ fontSize: '11px', fontWeight: '600', color: '#64748b', margin: 0, textTransform: 'uppercase', letterSpacing: '0.5px' }}>Total</p>
                      </div>
                    </div>
                    {(user.commissionRecipients || []).length > 0 && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center', marginTop: '12px' }}>
                        <span style={{ fontSize: '11px', fontWeight: '600', color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.5px' }}>Commission</span>
                        {user.commissionRecipients.slice(0, 2).map(r => (
                          <span key={r.userId} style={{ padding: '4px 10px', borderRadius: '20px', backgroundColor: '#eef2ff', color: '#4338ca', fontSize: '11px', fontWeight: '600', border: '1px solid #c7d2fe' }}>
                            {r.name || 'User'} {r.percentage}%
                          </span>
                        ))}
                        {user.commissionRecipients.length > 2 && (
                          <span style={{ fontSize: '11px', color: '#64748b', fontWeight: '600' }}>+{user.commissionRecipients.length - 2} more</span>
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* Pagination */}
            {pagination.totalPages > 1 && (
              <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', gap: '12px', marginTop: '32px' }}>
                <button
                  onClick={() => setPagination({...pagination, page: pagination.page - 1})}
                  disabled={pagination.page === 1}
                  style={{ padding: '12px 20px', borderRadius: '12px', backgroundColor: '#ffffff', border: '2px solid #e2e8f0', fontSize: '14px', fontWeight: '600', cursor: pagination.page === 1 ? 'not-allowed' : 'pointer', opacity: pagination.page === 1 ? 0.5 : 1, transition: 'all 0.2s' }}
                  onMouseEnter={(e) => { if (pagination.page !== 1) e.target.style.backgroundColor = '#f8fafc'; }}
                  onMouseLeave={(e) => { if (pagination.page !== 1) e.target.style.backgroundColor = '#ffffff'; }}
                >
                  Previous
                </button>
                <span style={{ padding: '12px 16px', fontSize: '14px', fontWeight: '500', color: '#64748b' }}>Page {pagination.page} of {pagination.totalPages}</span>
                <button
                  onClick={() => setPagination({...pagination, page: pagination.page + 1})}
                  disabled={pagination.page === pagination.totalPages}
                  style={{ padding: '12px 20px', borderRadius: '12px', backgroundColor: '#ffffff', border: '2px solid #e2e8f0', fontSize: '14px', fontWeight: '600', cursor: pagination.page === pagination.totalPages ? 'not-allowed' : 'pointer', opacity: pagination.page === pagination.totalPages ? 0.5 : 1, transition: 'all 0.2s' }}
                  onMouseEnter={(e) => { if (pagination.page !== pagination.totalPages) e.target.style.backgroundColor = '#f8fafc'; }}
                  onMouseLeave={(e) => { if (pagination.page !== pagination.totalPages) e.target.style.backgroundColor = '#ffffff'; }}
                >
                  Next
                </button>
              </div>
            )}
          </div>
        )}

        {/* USER DETAIL VIEW */}
        {activeView === 'userManager' && selectedUser && (
          <div style={{ maxWidth: '1200px', margin: '0 auto', width: '100%', padding: '0 16px' }}>
            {/* Back Button */}
            <button
              onClick={handleBackToList}
              style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '12px 20px', backgroundColor: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '12px', cursor: 'pointer', marginBottom: '24px', fontWeight: '500', color: '#475569', transition: 'all 0.2s' }}
              onMouseEnter={(e) => e.target.style.backgroundColor = '#f8fafc'}
              onMouseLeave={(e) => e.target.style.backgroundColor = '#ffffff'}
            >
              <span style={{ fontSize: '16px' }}>←</span>
              Back to Users
            </button>

            {detailLoading ? (
              <div style={{ backgroundColor: '#ffffff', borderRadius: '16px', padding: '48px', textAlign: 'center', boxShadow: '0 1px 3px rgba(0,0,0,0.08)' }}>
                <div style={{ width: '48px', height: '48px', border: '4px solid #e2e8f0', borderTop: '4px solid #6366f1', borderRadius: '50%', animation: 'spin 1s linear infinite', margin: '0 auto 16px' }}></div>
                <p style={{ color: '#64748b', fontSize: '14px' }}>Loading user details...</p>
              </div>
            ) : (
              <>
                {/* Header Card - Client Info */}
                <div style={{ backgroundColor: '#ffffff', borderRadius: '20px', padding: '28px', marginBottom: '20px', boxShadow: '0 1px 3px rgba(0,0,0,0.06)' }}>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '20px', marginBottom: '20px', paddingBottom: '20px', borderBottom: '1px solid #f1f5f9' }}>
                    {/* Avatar and Info */}
                    <div style={{ display: 'flex', alignItems: 'flex-start', gap: '20px', flexWrap: 'wrap' }}>
                      {/* Avatar */}
                      <div style={{ position: 'relative' }}>
                        {userDetail?.profile?.avatarUrl ? (
                          <img src={userDetail.profile.avatarUrl} alt="User" style={{ width: '80px', height: '80px', borderRadius: '20px', objectFit: 'cover', border: '2px solid #e2e8f0' }} />
                        ) : (
                          <div style={{ width: '80px', height: '80px', borderRadius: '20px', background: 'linear-gradient(135deg, #6366f1 0%, #8b5cf6 100%)', display: 'flex', alignItems: 'center', justifyContent: 'center', border: '2px solid #e2e8f0' }}>
                            <span style={{ fontSize: '32px', fontWeight: '700', color: '#fff' }}>
                              {userDetail?.profile?.name?.charAt(0) || userDetail?.identifier?.charAt(0) || 'U'}
                            </span>
                          </div>
                        )}
                        <div style={{ position: 'absolute', bottom: '-4px', right: '-4px', width: '28px', height: '28px', borderRadius: '8px', background: userDetail?.status === 'ACTIVE' ? '#22c55e' : '#f59e0b', display: 'flex', alignItems: 'center', justifyContent: 'center', border: '3px solid #fff' }}>
                          <span style={{ fontSize: '12px' }}>{userDetail?.status === 'ACTIVE' ? '✓' : '⏸'}</span>
                        </div>
                      </div>

                      {/* Info */}
                      <div style={{ flex: 1, minWidth: '200px' }}>
                        <h2 style={{ fontSize: '24px', fontWeight: '700', color: '#0f172a', margin: '0 0 6px 0', wordBreak: 'break-word' }}>
                          {userDetail?.profile?.name || userDetail?.identifier}
                        </h2>
                        <p style={{ fontSize: '14px', color: '#64748b', margin: '0 0 12px 0', wordBreak: 'break-word' }}>{userDetail?.identifier}</p>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                          <span style={{ padding: '6px 14px', backgroundColor: userDetail?.status === 'ACTIVE' ? '#ecfdf5' : '#fffbeb', color: userDetail?.status === 'ACTIVE' ? '#16a34a' : '#f59e0b', fontSize: '12px', fontWeight: '600', borderRadius: '20px', border: `1px solid ${userDetail?.status === 'ACTIVE' ? '#a7f3d0' : '#fde68a'}` }}>
                            {userDetail?.status}
                          </span>
                          <span style={{ padding: '6px 14px', backgroundColor: '#f8fafc', color: '#64748b', fontSize: '12px', fontWeight: '500', borderRadius: '20px', border: '1px solid #e2e8f0' }}>
                            CLIENT
                          </span>
                          {userDetail?.profile?.company && (
                            <span style={{ padding: '6px 14px', backgroundColor: '#f8fafc', color: '#64748b', fontSize: '12px', fontWeight: '500', borderRadius: '20px', border: '1px solid #e2e8f0' }}>
                              🏢 {userDetail.profile.company}
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Actions */}
                      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                        {userDetail?.status === 'ACTIVE' ? (
                          <button
                            onClick={() => setShowSuspendModal(true)}
                            disabled={saving}
                            style={{ padding: '10px 18px', backgroundColor: '#fffbeb', color: '#f59e0b', fontSize: '13px', fontWeight: '600', borderRadius: '10px', border: '1px solid #fde68a', cursor: saving ? 'not-allowed' : 'pointer', transition: 'all 0.2s', opacity: saving ? 0.6 : 1 }}
                            onMouseEnter={(e) => !saving && (e.target.style.backgroundColor = '#fef3c7')}
                            onMouseLeave={(e) => !saving && (e.target.style.backgroundColor = '#fffbeb')}
                          >
                            Suspend
                          </button>
                        ) : (
                          <button
                            onClick={() => handleActivateUser(selectedUser.id)}
                            disabled={saving}
                            style={{ padding: '10px 18px', backgroundColor: '#ecfdf5', color: '#16a34a', fontSize: '13px', fontWeight: '600', borderRadius: '10px', border: '1px solid #a7f3d0', cursor: saving ? 'not-allowed' : 'pointer', transition: 'all 0.2s', opacity: saving ? 0.6 : 1 }}
                            onMouseEnter={(e) => !saving && (e.target.style.backgroundColor = '#d1fae5')}
                            onMouseLeave={(e) => !saving && (e.target.style.backgroundColor = '#ecfdf5')}
                          >
                            Activate
                          </button>
                        )}
                        <button
                          onClick={() => setShowDeleteModal(true)}
                          disabled={saving}
                          style={{ padding: '10px 18px', backgroundColor: '#fef2f2', color: '#dc2626', fontSize: '13px', fontWeight: '600', borderRadius: '10px', border: '1px solid #fecaca', cursor: saving ? 'not-allowed' : 'pointer', transition: 'all 0.2s', opacity: saving ? 0.6 : 1 }}
                          onMouseEnter={(e) => !saving && (e.target.style.backgroundColor = '#fee2e2')}
                          onMouseLeave={(e) => !saving && (e.target.style.backgroundColor = '#fef2f2')}
                        >
                          Delete
                        </button>
                        <button
                          onClick={() => setShowPasswordResetModal(true)}
                          disabled={saving}
                          style={{ padding: '10px 18px', backgroundColor: '#ede9fe', color: '#7c3aed', fontSize: '13px', fontWeight: '600', borderRadius: '10px', border: '1px solid #ddd6fe', cursor: saving ? 'not-allowed' : 'pointer', transition: 'all 0.2s', opacity: saving ? 0.6 : 1 }}
                          onMouseEnter={(e) => !saving && (e.target.style.backgroundColor = '#ddd6fe')}
                          onMouseLeave={(e) => !saving && (e.target.style.backgroundColor = '#ede9fe')}
                        >
                          Reset Password
                        </button>
                      </div>
                    </div>

                    {/* Profile Details */}
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '16px', width: '100%' }}>
                      <div>
                        <div style={{ fontSize: '11px', fontWeight: '600', color: '#94a3b8', marginBottom: '6px', textTransform: 'uppercase', letterSpacing: '0.5px' }}>Phone</div>
                        <div style={{ fontSize: '14px', fontWeight: '500', color: '#1e293b', wordBreak: 'break-word' }}>{userDetail?.profile?.phone || 'Not set'}</div>
                      </div>
                      <div>
                        <div style={{ fontSize: '11px', fontWeight: '600', color: '#94a3b8', marginBottom: '6px', textTransform: 'uppercase', letterSpacing: '0.5px' }}>Designation</div>
                        <div style={{ fontSize: '14px', fontWeight: '500', color: '#1e293b', wordBreak: 'break-word' }}>{userDetail?.profile?.designation || 'Not set'}</div>
                      </div>
                      <div>
                        <div style={{ fontSize: '11px', fontWeight: '600', color: '#94a3b8', marginBottom: '6px', textTransform: 'uppercase', letterSpacing: '0.5px' }}>Joined</div>
                        <div style={{ fontSize: '14px', fontWeight: '500', color: '#1e293b' }}>
                          {userDetail?.createdAt ? new Date(userDetail.createdAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : 'N/A'}
                        </div>
                      </div>
                      <div>
                        <div style={{ fontSize: '11px', fontWeight: '600', color: '#94a3b8', marginBottom: '6px', textTransform: 'uppercase', letterSpacing: '0.5px' }}>Last Active</div>
                        <div style={{ fontSize: '14px', fontWeight: '500', color: '#1e293b' }}>
                          {userDetail?.lastActivityAt ? new Date(userDetail.lastActivityAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : 'N/A'}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Client Settings */}
                <div style={{ backgroundColor: '#ffffff', borderRadius: '16px', padding: '20px', marginBottom: '20px', boxShadow: '0 1px 3px rgba(0,0,0,0.06)' }}>
                  <h3 style={{ fontSize: '15px', fontWeight: '700', color: '#0f172a', margin: '0 0 16px 0' }}>Account Settings</h3>
                  <div style={{ marginBottom: '16px' }}>
                    <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#475569', marginBottom: '8px' }}>Default Upload Folder (Google Drive Link)</label>
                    <input
                      type="text"
                      value={clientSettings.defaultUploadFolder}
                      onChange={(e) => setClientSettings({ ...clientSettings, defaultUploadFolder: e.target.value })}
                      placeholder="https://drive.google.com/drive/folders/..."
                      style={{ width: '100%', padding: '12px 14px', fontSize: '14px', border: '1px solid #e2e8f0', borderRadius: '10px', outline: 'none', boxSizing: 'border-box' }}
                    />
                    <p style={{ fontSize: '12px', color: '#94a3b8', margin: '8px 0 0' }}>Used as fallback when task has no upload folder set</p>
                  </div>
                  <button
                    onClick={handleSaveClientSettings}
                    disabled={savingClientSettings}
                    style={{ padding: '10px 20px', backgroundColor: '#6366f1', color: '#fff', fontSize: '13px', fontWeight: '600', borderRadius: '10px', border: 'none', cursor: savingClientSettings ? 'not-allowed' : 'pointer', opacity: savingClientSettings ? 0.6 : 1 }}
                  >
                    {savingClientSettings ? 'Saving...' : 'Save Settings'}
                  </button>
                </div>

                {/* USER-LEVEL PAYMENT COMMISSION — Admin → Users only */}
                <div style={{ backgroundColor: '#ffffff', borderRadius: '16px', padding: '20px', marginBottom: '20px', boxShadow: '0 1px 3px rgba(0,0,0,0.06)' }}>
                  <h3 style={{ fontSize: '15px', fontWeight: '700', color: '#0f172a', margin: '0 0 6px 0' }}>Payment Commission Recipients</h3>
                  <p style={{ fontSize: '12px', color: '#64748b', margin: '0 0 16px' }}>
                    Earned on money actually received — approved credits recharges and direct UPI plan payments. Plan credit-consumption commission is configured separately per Plan.
                  </p>

                  {commissionRecipients.length > 0 ? (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginBottom: '16px' }}>
                      {commissionRecipients.map(r => (
                        <span key={r.userId} style={{ padding: '6px 12px', borderRadius: '20px', backgroundColor: '#eef2ff', color: '#4338ca', fontSize: '12px', fontWeight: '600', border: '1px solid #c7d2fe' }}>
                          {r.name || r.identifier || 'User'} — {r.percentage}%
                        </span>
                      ))}
                    </div>
                  ) : (
                    <p style={{ fontSize: '13px', color: '#94a3b8', margin: '0 0 16px' }}>No recipients assigned.</p>
                  )}

                  {commissionDraft.map((row, idx) => {
                    const selectedIds = commissionDraft.map(r => r.userId).filter(Boolean);
                    return (
                      <div key={idx} style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', marginBottom: '10px', padding: '12px', backgroundColor: '#f8fafc', borderRadius: '10px', border: '1px solid #e2e8f0' }}>
                        <select
                          value={row.userId}
                          onChange={(e) => updateCommissionRecipient(idx, 'userId', e.target.value)}
                          style={{ flex: '1 1 220px', minWidth: '0', padding: '10px 12px', fontSize: '13px', border: '1px solid #e2e8f0', borderRadius: '8px', backgroundColor: '#fff', boxSizing: 'border-box' }}
                        >
                          <option value="">Select user...</option>
                          {recipientOptions
                            .filter(u => u.id !== selectedUser?.id && (!selectedIds.includes(u.id) || u.id === row.userId))
                            .map(u => <option key={u.id} value={u.id}>{u.name || u.identifier}</option>)}
                        </select>
                        <input
                          type="number"
                          min="0"
                          max="100"
                          step="0.01"
                          value={row.percentage}
                          onChange={(e) => updateCommissionRecipient(idx, 'percentage', e.target.value)}
                          placeholder="%"
                          style={{ width: '90px', padding: '10px 12px', fontSize: '13px', border: '1px solid #e2e8f0', borderRadius: '8px', boxSizing: 'border-box' }}
                        />
                        <span style={{ fontSize: '13px', color: '#475569' }}>%</span>
                        <button
                          onClick={() => removeCommissionRecipient(idx)}
                          style={{ padding: '8px 12px', backgroundColor: '#fef2f2', color: '#dc2626', fontSize: '12px', fontWeight: '600', borderRadius: '8px', border: '1px solid #fecaca', cursor: 'pointer' }}
                        >
                          Remove
                        </button>
                      </div>
                    );
                  })}

                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                    <button
                      onClick={addCommissionRecipient}
                      disabled={commissionDraft.length >= 20}
                      style={{ padding: '10px 16px', backgroundColor: '#eef2ff', color: '#4338ca', fontSize: '13px', fontWeight: '600', borderRadius: '10px', border: '1px solid #c7d2fe', cursor: commissionDraft.length >= 20 ? 'not-allowed' : 'pointer' }}
                    >
                      + Add Recipient
                    </button>
                    <button
                      onClick={handleSaveCommissionRecipients}
                      disabled={savingCommissionRecipients}
                      style={{ padding: '10px 20px', backgroundColor: '#6366f1', color: '#fff', fontSize: '13px', fontWeight: '600', borderRadius: '10px', border: 'none', cursor: savingCommissionRecipients ? 'not-allowed' : 'pointer', opacity: savingCommissionRecipients ? 0.6 : 1 }}
                    >
                      {savingCommissionRecipients ? 'Saving...' : 'Save Recipients'}
                    </button>
                    <span style={{ fontSize: '12px', color: '#64748b' }}>
                      Total: {commissionDraft.reduce((sum, r) => sum + (Number(r.percentage) || 0), 0)}% (max 100%)
                    </span>
                  </div>
                </div>

                {/* Quick Actions */}
                <div style={{ backgroundColor: '#ffffff', borderRadius: '16px', padding: '20px', marginBottom: '20px', boxShadow: '0 1px 3px rgba(0,0,0,0.06)' }}>
                  <h3 style={{ fontSize: '15px', fontWeight: '700', color: '#0f172a', margin: '0 0 16px 0' }}>Quick Actions</h3>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '10px' }}>
                    <button
                      onClick={() => setShowPlanModal(true)}
                      style={{ padding: '14px', backgroundColor: '#f8fafc', borderRadius: '12px', border: 'none', cursor: 'pointer', textAlign: 'left', transition: 'all 0.2s', display: 'flex', alignItems: 'center', gap: '12px' }}
                      onMouseEnter={(e) => { e.target.style.backgroundColor = '#eff6ff'; }}
                      onMouseLeave={(e) => { e.target.style.backgroundColor = '#f8fafc'; }}
                    >
                      <div style={{ width: '40px', height: '40px', borderRadius: '10px', backgroundColor: '#dbeafe', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '18px' }}>📦</div>
                      <div>
                        <div style={{ fontSize: '14px', fontWeight: '600', color: '#0f172a', marginBottom: '2px' }}>Assign Plan</div>
                        <div style={{ fontSize: '12px', color: '#64748b' }}>Add service plan</div>
                      </div>
                    </button>
                    <button
                      onClick={() => setShowTaskModal(true)}
                      style={{ padding: '14px', backgroundColor: '#f8fafc', borderRadius: '12px', border: 'none', cursor: 'pointer', textAlign: 'left', transition: 'all 0.2s', display: 'flex', alignItems: 'center', gap: '12px' }}
                      onMouseEnter={(e) => { e.target.style.backgroundColor = '#f0fdf4'; }}
                      onMouseLeave={(e) => { e.target.style.backgroundColor = '#f8fafc'; }}
                    >
                      <div style={{ width: '40px', height: '40px', borderRadius: '10px', backgroundColor: '#dcfce7', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '18px' }}>✏️</div>
                      <div>
                        <div style={{ fontSize: '14px', fontWeight: '600', color: '#0f172a', marginBottom: '2px' }}>Create Task</div>
                        <div style={{ fontSize: '12px', color: '#64748b' }}>New custom task</div>
                      </div>
                    </button>
                    <button
                      onClick={() => setShowWalletModal(true)}
                      style={{ padding: '14px', backgroundColor: '#f8fafc', borderRadius: '12px', border: 'none', cursor: 'pointer', textAlign: 'left', transition: 'all 0.2s', display: 'flex', alignItems: 'center', gap: '12px' }}
                      onMouseEnter={(e) => { e.target.style.backgroundColor = '#fffbeb'; }}
                      onMouseLeave={(e) => { e.target.style.backgroundColor = '#f8fafc'; }}
                    >
                      <div style={{ width: '40px', height: '40px', borderRadius: '10px', backgroundColor: '#fef3c7', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '18px' }}>💰</div>
                      <div>
                        <div style={{ fontSize: '14px', fontWeight: '600', color: '#0f172a', marginBottom: '2px' }}>Credits</div>
                        <div style={{ fontSize: '12px', color: '#64748b' }}>Add/deduct credits</div>
                      </div>
                    </button>
                    <button
                      onClick={() => setShowNoticeModal(true)}
                      style={{ padding: '14px', backgroundColor: '#f8fafc', borderRadius: '12px', border: 'none', cursor: 'pointer', textAlign: 'left', transition: 'all 0.2s', display: 'flex', alignItems: 'center', gap: '12px' }}
                      onMouseEnter={(e) => { e.target.style.backgroundColor = '#faf5ff'; }}
                      onMouseLeave={(e) => { e.target.style.backgroundColor = '#f8fafc'; }}
                    >
                      <div style={{ width: '40px', height: '40px', borderRadius: '10px', backgroundColor: '#f3e8ff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '18px' }}>📢</div>
                      <div>
                        <div style={{ fontSize: '14px', fontWeight: '600', color: '#0f172a', marginBottom: '2px' }}>Send Notice</div>
                        <div style={{ fontSize: '12px', color: '#64748b' }}>Important message</div>
                      </div>
                    </button>
                  </div>
                </div>

                {/* Stats Cards */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '12px', marginBottom: '20px' }}>
                  <div style={{ backgroundColor: '#ffffff', borderRadius: '16px', padding: '20px', boxShadow: '0 1px 3px rgba(0,0,0,0.06)' }}>
                    <div style={{ fontSize: '12px', fontWeight: '600', color: '#64748b', marginBottom: '8px', textTransform: 'uppercase', letterSpacing: '0.5px' }}>Available Credits</div>
                    <div style={{ fontSize: '32px', fontWeight: '800', color: '#22c55e', marginBottom: '4px' }}>{userStats?.walletBalance || 0}</div>
                    <div style={{ fontSize: '13px', color: '#64748b' }}>credits</div>
                  </div>
                  <div style={{ backgroundColor: '#ffffff', borderRadius: '16px', padding: '20px', boxShadow: '0 1px 3px rgba(0,0,0,0.06)' }}>
                    <div style={{ fontSize: '12px', fontWeight: '600', color: '#64748b', marginBottom: '8px', textTransform: 'uppercase', letterSpacing: '0.5px' }}>Active Tasks</div>
                    <div style={{ fontSize: '32px', fontWeight: '800', color: '#3b82f6', marginBottom: '4px' }}>{userStats?.activeTasks || 0}</div>
                    <div style={{ fontSize: '13px', color: '#64748b' }}>in progress</div>
                  </div>
                  <div style={{ backgroundColor: '#ffffff', borderRadius: '16px', padding: '20px', boxShadow: '0 1px 3px rgba(0,0,0,0.06)' }}>
                    <div style={{ fontSize: '12px', fontWeight: '600', color: '#64748b', marginBottom: '8px', textTransform: 'uppercase', letterSpacing: '0.5px' }}>Pending</div>
                    <div style={{ fontSize: '32px', fontWeight: '800', color: '#f59e0b', marginBottom: '4px' }}>{userStats?.pendingTasks || 0}</div>
                    <div style={{ fontSize: '13px', color: '#64748b' }}>awaiting</div>
                  </div>
                  <div style={{ backgroundColor: '#ffffff', borderRadius: '16px', padding: '20px', boxShadow: '0 1px 3px rgba(0,0,0,0.06)' }}>
                    <div style={{ fontSize: '12px', fontWeight: '600', color: '#64748b', marginBottom: '8px', textTransform: 'uppercase', letterSpacing: '0.5px' }}>Completed</div>
                    <div style={{ fontSize: '32px', fontWeight: '800', color: '#0f172a', marginBottom: '4px' }}>{userStats?.completedTasks || 0}</div>
                    <div style={{ fontSize: '13px', color: '#64748b' }}>finished</div>
                  </div>
                </div>

                {/* Tabs Navigation */}
                <div className="premium-tab-bar" data-theme="indigo" style={{ display: 'flex', gap: '6px', marginBottom: '20px', overflowX: 'auto', paddingBottom: '4px' }}>
                  {['overview', 'tasks', 'wallet', 'purchases', 'responses', 'employees'].map(tab => (
                    <button
                      key={tab}
                      onClick={() => setActiveUserTab(tab)}
                      className={`premium-tab${activeUserTab === tab ? ' active' : ''}`}
                      style={{
                        padding: '10px 20px',
                        fontSize: '14px',
                        fontWeight: '600',
                        borderRadius: '10px',
                        whiteSpace: 'nowrap'
                      }}
                    >
                      {tab.charAt(0).toUpperCase() + tab.slice(1)}
                    </button>
                  ))}
                </div>

                {/* Tab Content */}
                {activeUserTab === 'overview' && (
                  <div style={{ backgroundColor: '#ffffff', borderRadius: '16px', padding: '32px', boxShadow: '0 1px 3px rgba(0,0,0,0.06)' }}>
                    <h3 style={{ fontSize: '16px', fontWeight: '700', color: '#0f172a', margin: '0 0 16px' }}>Account Information</h3>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '16px', marginBottom: '24px' }}>
                      <div>
                        <div style={{ fontSize: '12px', fontWeight: '600', color: '#64748b', marginBottom: '4px' }}>Name</div>
                        <div style={{ fontSize: '14px', color: '#0f172a' }}>{userDetail?.name || 'N/A'}</div>
                      </div>
                      <div>
                        <div style={{ fontSize: '12px', fontWeight: '600', color: '#64748b', marginBottom: '4px' }}>Email</div>
                        <div style={{ fontSize: '14px', color: '#0f172a' }}>{userDetail?.email || 'N/A'}</div>
                      </div>
                      <div>
                        <div style={{ fontSize: '12px', fontWeight: '600', color: '#64748b', marginBottom: '4px' }}>Phone</div>
                        <div style={{ fontSize: '14px', color: '#0f172a' }}>{userDetail?.phone || userDetail?.profile?.phone || 'N/A'}</div>
                      </div>
                      <div>
                        <div style={{ fontSize: '12px', fontWeight: '600', color: '#64748b', marginBottom: '4px' }}>Joined</div>
                        <div style={{ fontSize: '14px', color: '#0f172a' }}>{userDetail?.createdAt ? new Date(userDetail.createdAt).toLocaleDateString() : 'N/A'}</div>
                      </div>
                    </div>
                    <h3 style={{ fontSize: '16px', fontWeight: '700', color: '#0f172a', margin: '0 0 16px' }}>Activity Summary</h3>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '12px' }}>
                      <div style={{ padding: '16px', backgroundColor: '#f8fafc', borderRadius: '12px' }}>
                        <div style={{ fontSize: '24px', fontWeight: '800', color: '#3b82f6' }}>{userTasks.length}</div>
                        <div style={{ fontSize: '12px', color: '#64748b', marginTop: '4px' }}>Total Tasks</div>
                      </div>
                      <div style={{ padding: '16px', backgroundColor: '#f8fafc', borderRadius: '12px' }}>
                        <div style={{ fontSize: '24px', fontWeight: '800', color: '#22c55e' }}>{userWallet.balance}</div>
                        <div style={{ fontSize: '12px', color: '#64748b', marginTop: '4px' }}>Wallet Balance</div>
                      </div>
                      <div style={{ padding: '16px', backgroundColor: '#f8fafc', borderRadius: '12px' }}>
                        <div style={{ fontSize: '24px', fontWeight: '800', color: '#6366f1' }}>{userPurchases.length}</div>
                        <div style={{ fontSize: '12px', color: '#64748b', marginTop: '4px' }}>Purchases</div>
                      </div>
                      <div style={{ padding: '16px', backgroundColor: '#f8fafc', borderRadius: '12px' }}>
                        <div style={{ fontSize: '24px', fontWeight: '800', color: '#f59e0b' }}>{userResponses.length}</div>
                        <div style={{ fontSize: '12px', color: '#64748b', marginTop: '4px' }}>Responses</div>
                      </div>
                      <div style={{ padding: '16px', backgroundColor: '#f8fafc', borderRadius: '12px' }}>
                        <div style={{ fontSize: '24px', fontWeight: '800', color: '#8b5cf6' }}>{userWallet.transactions?.length || 0}</div>
                        <div style={{ fontSize: '12px', color: '#64748b', marginTop: '4px' }}>Transactions</div>
                      </div>
                    </div>
                  </div>
                )}

                {/* Tasks Tab */}
                {activeUserTab === 'tasks' && (
                  <div style={{ backgroundColor: '#ffffff', borderRadius: '16px', boxShadow: '0 1px 3px rgba(0,0,0,0.06)', overflow: 'hidden' }}>
                    {userTasks.length === 0 ? (
                      <div style={{ padding: '48px', textAlign: 'center', color: '#64748b' }}>No tasks found</div>
                    ) : (
                      <div>
                        {userTasks.map(task => (
                          <div
                            key={task.id}
                            onClick={() => navigate(`/tasks/${task.id}`)}
                            style={{ padding: '16px 20px', borderBottom: '1px solid #f1f5f9', cursor: 'pointer', transition: 'background 0.2s' }}
                            onMouseEnter={(e) => e.target.style.backgroundColor = '#f8fafc'}
                            onMouseLeave={(e) => e.target.style.backgroundColor = '#ffffff'}
                          >
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                              <div>
                                <h4 style={{ fontSize: '14px', fontWeight: '600', color: '#0f172a', margin: '0 0 4px 0' }}>{task.title}</h4>
                                <p style={{ fontSize: '12px', color: '#64748b', margin: 0 }}>{new Date(task.createdAt).toLocaleDateString()}</p>
                              </div>
                              <div style={{ textAlign: 'right' }}>
                                <span style={{
                                  display: 'inline-block',
                                  padding: '4px 10px',
                                  borderRadius: '20px',
                                  fontSize: '11px',
                                  fontWeight: '600',
                                  backgroundColor: task.status === 'COMPLETED' ? '#ecfdf5' : task.status === 'ACTIVE' ? '#eff6ff' : '#f8fafc',
                                  color: task.status === 'COMPLETED' ? '#16a34a' : task.status === 'ACTIVE' ? '#3b82f6' : '#64748b'
                                }}>
                                  {task.status}
                                </span>
                                <p style={{ fontSize: '12px', color: '#64748b', margin: '6px 0 0 0' }}>{task.creditCost} credits</p>
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* Wallet Tab */}
                {activeUserTab === 'wallet' && (
                  <div>
                    <div style={{ background: 'linear-gradient(135deg, #6366f1 0%, #8b5cf6 100%)', borderRadius: '16px', padding: '20px', marginBottom: '16px', color: '#ffffff' }}>
                      <p style={{ fontSize: '13px', opacity: 0.9, margin: '0 0 8px 0' }}>Current Balance</p>
                      <p style={{ fontSize: '32px', fontWeight: '800', margin: 0 }}>{userWallet.balance} credits</p>
                    </div>
                    <div style={{ backgroundColor: '#ffffff', borderRadius: '16px', boxShadow: '0 1px 3px rgba(0,0,0,0.06)', overflow: 'hidden' }}>
                      {userWallet.transactions.length === 0 ? (
                        <div style={{ padding: '48px', textAlign: 'center', color: '#64748b' }}>No transactions found</div>
                      ) : (
                        <div>
                          {userWallet.transactions.map(txn => (
                            <div key={txn.id} style={{ padding: '16px 20px', borderBottom: '1px solid #f1f5f9', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                              <div>
                                <p style={{ fontSize: '14px', fontWeight: '600', color: '#0f172a', margin: '0 0 4px 0' }}>{txn.description}</p>
                                <p style={{ fontSize: '12px', color: '#64748b', margin: 0 }}>{new Date(txn.createdAt).toLocaleDateString()}</p>
                              </div>
                              <span style={{ fontSize: '16px', fontWeight: '700', color: txn.amount > 0 ? '#22c55e' : '#ef4444' }}>
                                {txn.amount > 0 ? '+' : ''}{txn.amount}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* Purchases Tab */}
                {activeUserTab === 'purchases' && (
                  <div style={{ backgroundColor: '#ffffff', borderRadius: '16px', boxShadow: '0 1px 3px rgba(0,0,0,0.06)', overflow: 'hidden' }}>
                    {userPurchases.length === 0 ? (
                      <div style={{ padding: '48px', textAlign: 'center', color: '#64748b' }}>No purchases found</div>
                    ) : (
                      <div>
                        {userPurchases.map(p => (
                          <div key={p.taskId} style={{ padding: '16px 20px', borderBottom: '1px solid #f1f5f9', display: 'flex', alignItems: 'center', gap: '16px' }}>
                            {p.planImage && (
                              <img src={p.planImage} alt="" style={{ width: '64px', height: '64px', borderRadius: '12px', objectFit: 'cover' }} loading="lazy" />
                            )}
                            <div style={{ flex: 1 }}>
                              <h4 style={{ fontSize: '14px', fontWeight: '600', color: '#0f172a', margin: '0 0 4px 0' }}>{p.planTitle}</h4>
                              <p style={{ fontSize: '12px', color: '#64748b', margin: 0 }}>Purchased: {new Date(p.purchasedAt).toLocaleDateString()}</p>
                            </div>
                            <div style={{ textAlign: 'right' }}>
                              <p style={{ fontSize: '16px', fontWeight: '700', color: '#6366f1', margin: '0 0 6px 0' }}>{p.purchasePrice} credits</p>
                              <span style={{
                                display: 'inline-block',
                                padding: '4px 10px',
                                borderRadius: '20px',
                                fontSize: '11px',
                                fontWeight: '600',
                                backgroundColor: p.status === 'COMPLETED' ? '#ecfdf5' : '#eff6ff',
                                color: p.status === 'COMPLETED' ? '#16a34a' : '#3b82f6'
                              }}>
                                {p.status}
                              </span>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* Responses Tab */}
                {activeUserTab === 'responses' && (
                  <div style={{ backgroundColor: '#ffffff', borderRadius: '16px', boxShadow: '0 1px 3px rgba(0,0,0,0.06)', overflow: 'hidden' }}>
                    {userResponses.length === 0 ? (
                      <div style={{ padding: '48px', textAlign: 'center', color: '#64748b' }}>No responses found</div>
                    ) : (
                      <div>
                        {userResponses.map((r, idx) => (
                          <div key={idx} style={{ padding: '16px 20px', borderBottom: '1px solid #f1f5f9' }}>
                            <h4 style={{ fontSize: '14px', fontWeight: '600', color: '#0f172a', margin: '0 0 8px 0' }}>{r.noticeTitle}</h4>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                              <span style={{ padding: '4px 10px', borderRadius: '20px', fontSize: '11px', fontWeight: '600', backgroundColor: '#eef2ff', color: '#6366f1' }}>{r.noticeType}</span>
                              <span style={{ fontSize: '13px', color: '#64748b' }}>{r.value || r.responseType}</span>
                              <span style={{ fontSize: '11px', color: '#94a3b8', marginLeft: 'auto' }}>{new Date(r.respondedAt).toLocaleDateString()}</span>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* Employees Tab - Multi-Employee Role-Based Assignment */}
                {activeUserTab === 'employees' && (
                  <div>
                    <h3 style={{ fontSize: '18px', fontWeight: '700', color: '#0f172a', margin: '0 0 16px' }}>Assigned Team</h3>
                    <p style={{ fontSize: '13px', color: '#64748b', margin: '0 0 20px' }}>Assign multiple employees to each role. Commission is inherited from each employee's default settings.</p>

                    {employeeAssignmentsLoading ? (
                      <div style={{ backgroundColor: '#ffffff', borderRadius: '16px', padding: '48px', textAlign: 'center', boxShadow: '0 1px 3px rgba(0,0,0,0.06)' }}>
                        <div style={{ width: '40px', height: '40px', border: '4px solid #e2e8f0', borderTop: '4px solid #6366f1', borderRadius: '50%', animation: 'spin 1s linear infinite', margin: '0 auto 16px' }} />
                        <p style={{ color: '#64748b', fontSize: '14px', margin: 0 }}>Loading team...</p>
                      </div>
                    ) : (
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(340px, 1fr))', gap: '16px' }}>
                        {availableRoles.map(role => {
                          const roleKey = role.key;
                          const roleName = role.value.replace(/_/g, ' ');
                          const assignments = roleAssignments[roleKey] || [];
                          const isSaving = roleSaving[roleKey] || false;
                          const isAdding = addingEmployeeForRole === roleKey;
                          
                          // Get employees with this role who are not already assigned
                          const employeesForRole = availableEmployees.filter(emp => emp.defaultRole === roleKey);
                          const assignedEmployeeIds = assignments.map(a => a.employeeId);
                          const availableForAssignment = employeesForRole.filter(emp => !assignedEmployeeIds.includes(emp.id));
                          
                          return (
                            <div key={roleKey} style={{
                              backgroundColor: '#ffffff',
                              borderRadius: '16px',
                              padding: '20px',
                              boxShadow: '0 1px 3px rgba(0,0,0,0.06)',
                              border: assignments.length > 0 ? '2px solid #6366f1' : '1px solid #e2e8f0',
                              transition: 'all 0.2s'
                            }}>
                              {/* Role Header */}
                              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '14px' }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                                  <div style={{
                                    width: '36px',
                                    height: '36px',
                                    borderRadius: '10px',
                                    background: assignments.length > 0 ? 'linear-gradient(135deg, #6366f1 0%, #8b5cf6 100%)' : '#f1f5f9',
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    flexShrink: 0
                                  }}>
                                    <span style={{ fontSize: '16px' }}>{assignments.length > 0 ? '✓' : '👤'}</span>
                                  </div>
                                  <div>
                                    <div style={{ fontSize: '14px', fontWeight: '700', color: '#0f172a' }}>{roleName}</div>
                                    <div style={{ fontSize: '11px', color: '#94a3b8' }}>
                                      {assignments.length} {assignments.length === 1 ? 'assigned' : 'assigned'} • {employeesForRole.length} available
                                    </div>
                                  </div>
                                </div>
                                {assignments.length > 0 && (
                                  <button
                                    onClick={() => setAddingEmployeeForRole(isAdding ? null : roleKey)}
                                    disabled={isSaving || availableForAssignment.length === 0}
                                    style={{
                                      padding: '6px 12px',
                                      borderRadius: '8px',
                                      border: '1px solid #e2e8f0',
                                      backgroundColor: isAdding ? '#f1f5f9' : '#fff',
                                      fontSize: '12px',
                                      fontWeight: '600',
                                      color: '#6366f1',
                                      cursor: isSaving || availableForAssignment.length === 0 ? 'not-allowed' : 'pointer',
                                      opacity: isSaving || availableForAssignment.length === 0 ? 0.5 : 1,
                                    }}
                                  >
                                    {isAdding ? 'Cancel' : '+ Add'}
                                  </button>
                                )}
                              </div>

                              {/* Assigned Employees List */}
                              {assignments.length > 0 && (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: isAdding ? '12px' : '0' }}>
                                  {assignments.map((assignment) => {
                                    const emp = assignment.employee || availableEmployees.find(e => e.id === assignment.employeeId);
                                    if (!emp) return null;
                                    const commission = emp.commissionSettings?.enabled ? `${emp.commissionSettings.percentage}%` : 'No commission';
                                    return (
                                      <div key={assignment.assignmentId} style={{
                                        display: 'flex',
                                        alignItems: 'center',
                                        justifyContent: 'space-between',
                                        padding: '10px 12px',
                                        backgroundColor: '#f8fafc',
                                        borderRadius: '10px',
                                        border: '1px solid #e2e8f0'
                                      }}>
                                        <div style={{ flex: 1 }}>
                                          <div style={{ fontSize: '13px', fontWeight: '600', color: '#0f172a' }}>{emp.name}</div>
                                          <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>
                                            {roleName} • {commission}
                                          </div>
                                        </div>
                                        <button
                                          onClick={() => handleRemoveEmployeeFromRole(roleKey, assignment.assignmentId)}
                                          disabled={isSaving}
                                          style={{
                                            padding: '4px 8px',
                                            borderRadius: '6px',
                                            border: '1px solid #fecaca',
                                            backgroundColor: '#fff',
                                            fontSize: '11px',
                                            fontWeight: '500',
                                            color: '#dc2626',
                                            cursor: isSaving ? 'not-allowed' : 'pointer',
                                            opacity: isSaving ? 0.5 : 1,
                                          }}
                                        >
                                          Remove
                                        </button>
                                      </div>
                                    );
                                  })}
                                </div>
                              )}

                              {/* Add Employee Selector */}
                              {(isAdding || assignments.length === 0) && (
                                <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                                  <select
                                    value={newEmployeeSelection[roleKey] || ''}
                                    onChange={e => setNewEmployeeSelection(prev => ({ ...prev, [roleKey]: e.target.value }))}
                                    disabled={isSaving}
                                    style={{
                                      flex: 1,
                                      padding: '10px 12px',
                                      borderRadius: '10px',
                                      border: '2px solid #e2e8f0',
                                      fontSize: '13px',
                                      outline: 'none',
                                      backgroundColor: isSaving ? '#f8fafc' : '#ffffff',
                                      cursor: isSaving ? 'not-allowed' : 'pointer',
                                    }}
                                    onFocus={(e) => e.target.style.borderColor = '#6366f1'}
                                    onBlur={(e) => e.target.style.borderColor = '#e2e8f0'}
                                  >
                                    <option value="">Select employee...</option>
                                    {availableForAssignment.map(emp => {
                                      const commission = emp.commissionSettings?.enabled ? `${emp.commissionSettings.percentage}%` : 'No commission';
                                      return (
                                        <option key={emp.id} value={emp.id}>
                                          {emp.name} • {commission}
                                        </option>
                                      );
                                    })}
                                  </select>
                                  <button
                                    onClick={() => {
                                      const selectedId = newEmployeeSelection[roleKey];
                                      if (selectedId) {
                                        handleRoleAssignment(roleKey, selectedId);
                                      }
                                    }}
                                    disabled={isSaving || !newEmployeeSelection[roleKey]}
                                    style={{
                                      padding: '10px 16px',
                                      borderRadius: '10px',
                                      border: 'none',
                                      backgroundColor: '#6366f1',
                                      color: '#fff',
                                      fontSize: '13px',
                                      fontWeight: '600',
                                      cursor: isSaving || !newEmployeeSelection[roleKey] ? 'not-allowed' : 'pointer',
                                      opacity: isSaving || !newEmployeeSelection[roleKey] ? 0.5 : 1,
                                    }}
                                  >
                                    {isSaving ? '...' : 'Assign'}
                                  </button>
                                </div>
                              )}

                              {/* Empty state */}
                              {assignments.length === 0 && !isAdding && (
                                <button
                                  onClick={() => setAddingEmployeeForRole(roleKey)}
                                  style={{
                                    width: '100%',
                                    padding: '12px',
                                    borderRadius: '10px',
                                    border: '2px dashed #e2e8f0',
                                    backgroundColor: 'transparent',
                                    fontSize: '13px',
                                    fontWeight: '500',
                                    color: '#94a3b8',
                                    cursor: 'pointer',
                                  }}
                                >
                                  + Assign {roleName.toLowerCase()}
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* Wallet Modal */}
        {showWalletModal && (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" style={{ animation: 'fadeIn 0.2s ease' }} onClick={(e) => { if (e.target === e.currentTarget) setShowWalletModal(false); }}>
            <div className="bg-white rounded-2xl p-6 w-full max-w-md" style={{ animation: 'slideIn 0.3s ease' }}>
              <h3 className="text-lg font-bold mb-4">Modify Wallet</h3>
              <div className="space-y-4">
                <div className="flex gap-2">
                  <button onClick={() => setWalletAction({...walletAction, type: 'ADD'})} className={`flex-1 py-3 rounded-lg font-medium ${walletAction.type === 'ADD' ? 'bg-green-600 text-white' : 'bg-gray-100'}`}>
                    Add Credits
                  </button>
                  <button onClick={() => setWalletAction({...walletAction, type: 'DEDUCT'})} className={`flex-1 py-3 rounded-lg font-medium ${walletAction.type === 'DEDUCT' ? 'bg-red-600 text-white' : 'bg-gray-100'}`}>
                    Deduct Credits
                  </button>
                </div>
                <input type="number" placeholder="Amount" value={walletAction.amount} onChange={e => setWalletAction({...walletAction, amount: e.target.value})} className="w-full px-4 py-3 rounded-lg border" />
                <input type="text" placeholder="Description (optional)" value={walletAction.description} onChange={e => setWalletAction({...walletAction, description: e.target.value})} className="w-full px-4 py-3 rounded-lg border" />
                <div className="flex gap-2">
                  <button onClick={() => setShowWalletModal(false)} className="flex-1 py-3 rounded-lg border">Cancel</button>
                  <button onClick={handleWalletAction} disabled={saving} className="flex-1 py-3 rounded-lg bg-indigo-600 text-white font-medium disabled:opacity-50">
                    {saving ? 'Processing...' : 'Confirm'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Notice Modal */}
        {showNoticeModal && (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" style={{ animation: 'fadeIn 0.2s ease' }} onClick={(e) => { if (e.target === e.currentTarget) setShowNoticeModal(false); }}>
            <div className="bg-white rounded-2xl p-6 w-full max-w-md max-h-[90vh] overflow-y-auto" style={{ animation: 'slideIn 0.3s ease' }}>
              <h3 className="text-lg font-bold mb-4">Send Notice</h3>
              <div className="space-y-4">
                <input type="text" placeholder="Title" value={noticeData.title} onChange={e => setNoticeData({...noticeData, title: e.target.value})} className="w-full px-4 py-3 rounded-lg border" />
                <textarea placeholder="Content" value={noticeData.content} onChange={e => setNoticeData({...noticeData, content: e.target.value})} rows={4} className="w-full px-4 py-3 rounded-lg border" />
                <select value={noticeData.type} onChange={e => setNoticeData({...noticeData, type: e.target.value})} className="w-full px-4 py-3 rounded-lg border bg-white">
                  <option value="NOTICE">Notice</option>
                  <option value="UPDATE">Update</option>
                  <option value="REQUIREMENT">Requirement</option>
                  <option value="PROMOTION">Promotion</option>
                </select>
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={noticeData.responseRequired} onChange={e => setNoticeData({...noticeData, responseRequired: e.target.checked})} />
                  <span>Requires Response</span>
                </label>
                {noticeData.responseRequired && (
                  <select value={noticeData.responseType} onChange={e => setNoticeData({...noticeData, responseType: e.target.value})} className="w-full px-4 py-3 rounded-lg border bg-white">
                    <option value="NONE">None</option>
                    <option value="YES_NO">Yes/No</option>
                    <option value="RATING">Rating</option>
                    <option value="TEXT">Text</option>
                  </select>
                )}
                <div className="flex gap-2">
                  <button onClick={() => setShowNoticeModal(false)} className="flex-1 py-3 rounded-lg border">Cancel</button>
                  <button onClick={handleSendNotice} disabled={saving} className="flex-1 py-3 rounded-lg bg-indigo-600 text-white font-medium disabled:opacity-50">
                    {saving ? 'Sending...' : 'Send'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Task Modal */}
        {showTaskModal && (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" style={{ animation: 'fadeIn 0.2s ease' }} onClick={(e) => { if (e.target === e.currentTarget) setShowTaskModal(false); }}>
            <div className="bg-white rounded-2xl p-6 w-full max-w-md" style={{ animation: 'slideIn 0.3s ease' }}>
              <h3 className="text-lg font-bold mb-4">Create Task</h3>
              <div className="space-y-4">
                <input type="text" placeholder="Task Title" value={taskData.title} onChange={e => setTaskData({...taskData, title: e.target.value})} className="w-full px-4 py-3 rounded-lg border" />
                <textarea placeholder="Description" value={taskData.description} onChange={e => setTaskData({...taskData, description: e.target.value})} rows={3} className="w-full px-4 py-3 rounded-lg border" />
                <input type="number" placeholder="Credit Cost" value={taskData.creditCost} onChange={e => setTaskData({...taskData, creditCost: parseInt(e.target.value) || 0})} className="w-full px-4 py-3 rounded-lg border" />
                <select value={taskData.priority} onChange={e => setTaskData({...taskData, priority: e.target.value})} className="w-full px-4 py-3 rounded-lg border bg-white">
                  <option value="LOW">Low Priority</option>
                  <option value="NORMAL">Normal Priority</option>
                  <option value="HIGH">High Priority</option>
                  <option value="URGENT">Urgent</option>
                </select>
                <div className="flex gap-2">
                  <button onClick={() => setShowTaskModal(false)} className="flex-1 py-3 rounded-lg border">Cancel</button>
                  <button onClick={handleCreateTask} disabled={saving} className="flex-1 py-3 rounded-lg bg-indigo-600 text-white font-medium disabled:opacity-50">
                    {saving ? 'Creating...' : 'Create'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Plan Assignment Modal */}
        {showPlanModal && (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" style={{ animation: 'fadeIn 0.2s ease' }} onClick={(e) => { if (e.target === e.currentTarget) setShowPlanModal(false); }}>
            <div className="bg-white rounded-2xl p-6 w-full max-w-md" style={{ animation: 'slideIn 0.3s ease' }}>
              <h3 className="text-lg font-bold mb-4">Assign Plan</h3>
              <div className="space-y-4">
                <select value={selectedPlanId} onChange={e => setSelectedPlanId(e.target.value)} className="w-full px-4 py-3 rounded-lg border bg-white">
                  <option value="">Select a plan...</option>
                  {plans.map(plan => (
                    <option key={plan.id} value={plan.id}>{plan.title} - {plan.creditCost || plan.offerPrice} credits</option>
                  ))}
                </select>
                <div className="flex gap-2">
                  <button onClick={() => setShowPlanModal(false)} className="flex-1 py-3 rounded-lg border">Cancel</button>
                  <button onClick={handleAssignPlan} disabled={saving || !selectedPlanId} className="flex-1 py-3 rounded-lg bg-indigo-600 text-white font-medium disabled:opacity-50">
                    {saving ? 'Assigning...' : 'Assign'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Suspend Confirmation Modal */}
        {showSuspendModal && (
          <div style={{ position: 'fixed', inset: 0, backgroundColor: 'rgba(0,0,0,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 50, padding: '16px' }}>
            <div style={{ backgroundColor: '#ffffff', borderRadius: '20px', padding: '28px', width: '100%', maxWidth: '400px', boxShadow: '0 20px 40px rgba(0,0,0,0.2)' }}>
              <div style={{ fontSize: '48px', textAlign: 'center', marginBottom: '16px' }}>⚠️</div>
              <h3 style={{ fontSize: '20px', fontWeight: '700', color: '#0f172a', marginBottom: '12px', textAlign: 'center' }}>Suspend User?</h3>
              <p style={{ fontSize: '14px', color: '#64748b', marginBottom: '24px', textAlign: 'center', lineHeight: '1.6' }}>
                This user will be unable to log in until reactivated. Are you sure you want to suspend this account?
              </p>
              <div style={{ display: 'flex', gap: '12px' }}>
                <button onClick={() => setShowSuspendModal(false)} disabled={saving} style={{ flex: 1, padding: '12px', borderRadius: '12px', border: '2px solid #e2e8f0', backgroundColor: '#ffffff', fontSize: '14px', fontWeight: '600', cursor: saving ? 'not-allowed' : 'pointer', opacity: saving ? 0.5 : 1 }}>Cancel</button>
                <button onClick={() => handleSuspendUser(selectedUser.id)} disabled={saving} style={{ flex: 1, padding: '12px', borderRadius: '12px', border: 'none', backgroundColor: '#f59e0b', color: '#ffffff', fontSize: '14px', fontWeight: '600', cursor: saving ? 'not-allowed' : 'pointer', opacity: saving ? 0.5 : 1 }}>
                  {saving ? 'Suspending...' : 'Yes, Suspend'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Delete Confirmation Modal */}
        {showDeleteModal && (
          <div style={{ position: 'fixed', inset: 0, backgroundColor: 'rgba(0,0,0,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 50, padding: '16px' }}>
            <div style={{ backgroundColor: '#ffffff', borderRadius: '20px', padding: '28px', width: '100%', maxWidth: '400px', boxShadow: '0 20px 40px rgba(0,0,0,0.2)' }}>
              <div style={{ fontSize: '48px', textAlign: 'center', marginBottom: '16px' }}>🗑️</div>
              <h3 style={{ fontSize: '20px', fontWeight: '700', color: '#dc2626', marginBottom: '12px', textAlign: 'center' }}>Delete User?</h3>
              <p style={{ fontSize: '14px', color: '#64748b', marginBottom: '24px', textAlign: 'center', lineHeight: '1.6' }}>
                This will soft-delete the user account. The data will be retained but the user will be removed from the system. This action cannot be easily undone.
              </p>
              <div style={{ display: 'flex', gap: '12px' }}>
                <button onClick={() => setShowDeleteModal(false)} disabled={saving} style={{ flex: 1, padding: '12px', borderRadius: '12px', border: '2px solid #e2e8f0', backgroundColor: '#ffffff', fontSize: '14px', fontWeight: '600', cursor: saving ? 'not-allowed' : 'pointer', opacity: saving ? 0.5 : 1 }}>Cancel</button>
                <button onClick={() => handleDeleteUser(selectedUser.id)} disabled={saving} style={{ flex: 1, padding: '12px', borderRadius: '12px', border: 'none', backgroundColor: '#dc2626', color: '#ffffff', fontSize: '14px', fontWeight: '600', cursor: saving ? 'not-allowed' : 'pointer', opacity: saving ? 0.5 : 1 }}>
                  {saving ? 'Deleting...' : 'Yes, Delete'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Password Reset Modal */}
        {showPasswordResetModal && (
          <div style={{ position: 'fixed', inset: 0, backgroundColor: 'rgba(0,0,0,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 50, padding: '16px' }}>
            <div style={{ backgroundColor: '#ffffff', borderRadius: '20px', padding: '28px', width: '100%', maxWidth: '400px', boxShadow: '0 20px 40px rgba(0,0,0,0.2)' }}>
              <div style={{ fontSize: '48px', textAlign: 'center', marginBottom: '16px' }}>🔑</div>
              <h3 style={{ fontSize: '20px', fontWeight: '700', color: '#7c3aed', marginBottom: '12px', textAlign: 'center' }}>Reset User Password?</h3>
              <p style={{ fontSize: '14px', color: '#64748b', marginBottom: '20px', textAlign: 'center', lineHeight: '1.6' }}>
                Enter a new password for this user. They will be able to log in with the new credentials.
              </p>
              <div style={{ marginBottom: '16px' }}>
                <input
                  type="password"
                  placeholder="New Password"
                  value={passwordResetData.newPassword}
                  onChange={(e) => setPasswordResetData({...passwordResetData, newPassword: e.target.value})}
                  style={{ width: '100%', padding: '12px 16px', borderRadius: '12px', border: '2px solid #e2e8f0', fontSize: '14px', outline: 'none', transition: 'all 0.2s' }}
                  onFocus={(e) => e.target.style.borderColor = '#8b5cf6'}
                  onBlur={(e) => e.target.style.borderColor = '#e2e8f0'}
                />
              </div>
              <div style={{ marginBottom: '24px' }}>
                <input
                  type="password"
                  placeholder="Confirm Password"
                  value={passwordResetData.confirmPassword}
                  onChange={(e) => setPasswordResetData({...passwordResetData, confirmPassword: e.target.value})}
                  style={{ width: '100%', padding: '12px 16px', borderRadius: '12px', border: '2px solid #e2e8f0', fontSize: '14px', outline: 'none', transition: 'all 0.2s' }}
                  onFocus={(e) => e.target.style.borderColor = '#8b5cf6'}
                  onBlur={(e) => e.target.style.borderColor = '#e2e8f0'}
                />
              </div>
              <div style={{ display: 'flex', gap: '12px' }}>
                <button onClick={() => {
                  setShowPasswordResetModal(false);
                  setPasswordResetData({ newPassword: '', confirmPassword: '' });
                }} disabled={saving} style={{ flex: 1, padding: '12px', borderRadius: '12px', border: '2px solid #e2e8f0', backgroundColor: '#ffffff', fontSize: '14px', fontWeight: '600', cursor: saving ? 'not-allowed' : 'pointer', opacity: saving ? 0.5 : 1 }}>Cancel</button>
                <button onClick={handlePasswordReset} disabled={saving} style={{ flex: 1, padding: '12px', borderRadius: '12px', border: 'none', backgroundColor: '#7c3aed', color: '#ffffff', fontSize: '14px', fontWeight: '600', cursor: saving ? 'not-allowed' : 'pointer', opacity: saving ? 0.5 : 1 }}>
                  {saving ? 'Resetting...' : 'Reset Password'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Create User Modal */}
        {showCreateUserModal && (
          <div 
            style={{ 
              position: 'fixed', 
              top: 0, 
              left: 0, 
              right: 0, 
              bottom: 0, 
              backgroundColor: 'rgba(0, 0, 0, 0.6)', 
              display: 'flex', 
              alignItems: 'center', 
              justifyContent: 'center', 
              zIndex: 9999, 
              padding: '16px',
              backdropFilter: 'blur(4px)'
            }} 
            onClick={(e) => { if (e.target === e.currentTarget) setShowCreateUserModal(false); }}
            onKeyDown={(e) => { if (e.key === 'Escape') setShowCreateUserModal(false); }}
            tabIndex={-1}
          >
            <div 
              style={{ 
                backgroundColor: '#ffffff', 
                borderRadius: '16px', 
                padding: '24px', 
                width: '100%', 
                maxWidth: '440px', 
                maxHeight: 'calc(100vh - 120px)', 
                overflowY: 'auto', 
                boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.25)',
                position: 'relative'
              }}
              onClick={(e) => e.stopPropagation()}
            >
              {/* Header */}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '24px', paddingBottom: '16px', borderBottom: '1px solid #e2e8f0' }}>
                <h3 style={{ fontSize: '20px', fontWeight: '700', color: '#0f172a', margin: 0, display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <span style={{ fontSize: '24px' }}>👤</span>
                  Create New User
                </h3>
                <button 
                  onClick={() => setShowCreateUserModal(false)} 
                  style={{ 
                    width: '36px', 
                    height: '36px', 
                    borderRadius: '10px', 
                    border: 'none', 
                    backgroundColor: '#f1f5f9', 
                    cursor: 'pointer', 
                    display: 'flex', 
                    alignItems: 'center', 
                    justifyContent: 'center',
                    transition: 'all 0.2s'
                  }}
                  onMouseEnter={(e) => { e.target.style.backgroundColor = '#e2e8f0'; }}
                  onMouseLeave={(e) => { e.target.style.backgroundColor = '#f1f5f9'; }}
                >
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#64748b" strokeWidth="2.5">
                    <path d="M18 6L6 18M6 6l12 12" strokeLinecap="round" />
                  </svg>
                </button>
              </div>

              {/* Form Fields */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                {/* Email */}
                <div>
                  <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#334155', marginBottom: '8px' }}>Email / Identifier *</label>
                  <input 
                    type="email" 
                    placeholder="user@example.com" 
                    value={createUserData.identifier} 
                    onChange={e => setCreateUserData({...createUserData, identifier: e.target.value})} 
                    style={{ 
                      width: '100%', 
                      padding: '14px 16px', 
                      borderRadius: '12px', 
                      border: '2px solid #e2e8f0', 
                      fontSize: '14px', 
                      outline: 'none', 
                      transition: 'all 0.2s',
                      boxSizing: 'border-box'
                    }}
                    onFocus={(e) => { e.target.style.borderColor = '#6366f1'; e.target.style.boxShadow = '0 0 0 3px rgba(99, 102, 241, 0.1)'; }}
                    onBlur={(e) => { e.target.style.borderColor = '#e2e8f0'; e.target.style.boxShadow = 'none'; }}
                  />
                </div>

                {/* Password */}
                <div>
                  <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#334155', marginBottom: '8px' }}>Password *</label>
                  <input 
                    type="password" 
                    placeholder="Min. 6 characters" 
                    value={createUserData.password} 
                    onChange={e => setCreateUserData({...createUserData, password: e.target.value})} 
                    style={{ 
                      width: '100%', 
                      padding: '14px 16px', 
                      borderRadius: '12px', 
                      border: '2px solid #e2e8f0', 
                      fontSize: '14px', 
                      outline: 'none', 
                      transition: 'all 0.2s',
                      boxSizing: 'border-box'
                    }}
                    onFocus={(e) => { e.target.style.borderColor = '#6366f1'; e.target.style.boxShadow = '0 0 0 3px rgba(99, 102, 241, 0.1)'; }}
                    onBlur={(e) => { e.target.style.borderColor = '#e2e8f0'; e.target.style.boxShadow = 'none'; }}
                  />
                </div>

                {/* Confirm Password */}
                <div>
                  <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#334155', marginBottom: '8px' }}>Confirm Password *</label>
                  <input 
                    type="password" 
                    placeholder="Re-enter password" 
                    value={createUserData.confirmPassword} 
                    onChange={e => setCreateUserData({...createUserData, confirmPassword: e.target.value})} 
                    style={{ 
                      width: '100%', 
                      padding: '14px 16px', 
                      borderRadius: '12px', 
                      border: '2px solid #e2e8f0', 
                      fontSize: '14px', 
                      outline: 'none', 
                      transition: 'all 0.2s',
                      boxSizing: 'border-box'
                    }}
                    onFocus={(e) => { e.target.style.borderColor = '#6366f1'; e.target.style.boxShadow = '0 0 0 3px rgba(99, 102, 241, 0.1)'; }}
                    onBlur={(e) => { e.target.style.borderColor = '#e2e8f0'; e.target.style.boxShadow = 'none'; }}
                  />
                </div>

                {/* Role & Status Row */}
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                  <div>
                    <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#334155', marginBottom: '8px' }}>Role *</label>
                    <select 
                      value={createUserData.role} 
                      onChange={e => setCreateUserData({...createUserData, role: e.target.value})} 
                      style={{ 
                        width: '100%', 
                        padding: '14px 16px', 
                        borderRadius: '12px', 
                        border: '2px solid #e2e8f0', 
                        fontSize: '14px', 
                        outline: 'none', 
                        backgroundColor: '#ffffff', 
                        cursor: 'pointer',
                        boxSizing: 'border-box'
                      }}
                    >
                      <option value="CLIENT">Client</option>
                      <option value="ADMIN">Admin</option>
                    </select>
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#334155', marginBottom: '8px' }}>Status *</label>
                    <select 
                      value={createUserData.status} 
                      onChange={e => setCreateUserData({...createUserData, status: e.target.value})} 
                      style={{ 
                        width: '100%', 
                        padding: '14px 16px', 
                        borderRadius: '12px', 
                        border: '2px solid #e2e8f0', 
                        fontSize: '14px', 
                        outline: 'none', 
                        backgroundColor: '#ffffff', 
                        cursor: 'pointer',
                        boxSizing: 'border-box'
                      }}
                    >
                      <option value="ACTIVE">Active</option>
                      <option value="SUSPENDED">Suspended</option>
                      <option value="DISABLED">Disabled</option>
                    </select>
                  </div>
                </div>

                {/* Full Name */}
                <div>
                  <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#334155', marginBottom: '8px' }}>Full Name</label>
                  <input 
                    type="text" 
                    placeholder="John Doe" 
                    value={createUserData.name} 
                    onChange={e => setCreateUserData({...createUserData, name: e.target.value})} 
                    style={{ 
                      width: '100%', 
                      padding: '14px 16px', 
                      borderRadius: '12px', 
                      border: '2px solid #e2e8f0', 
                      fontSize: '14px', 
                      outline: 'none', 
                      transition: 'all 0.2s',
                      boxSizing: 'border-box'
                    }}
                    onFocus={(e) => { e.target.style.borderColor = '#6366f1'; e.target.style.boxShadow = '0 0 0 3px rgba(99, 102, 241, 0.1)'; }}
                    onBlur={(e) => { e.target.style.borderColor = '#e2e8f0'; e.target.style.boxShadow = 'none'; }}
                  />
                </div>

                {/* Phone */}
                <div>
                  <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#334155', marginBottom: '8px' }}>Phone</label>
                  <input 
                    type="tel" 
                    placeholder="+1 234 567 8900" 
                    value={createUserData.phone} 
                    onChange={e => setCreateUserData({...createUserData, phone: e.target.value})} 
                    style={{ 
                      width: '100%', 
                      padding: '14px 16px', 
                      borderRadius: '12px', 
                      border: '2px solid #e2e8f0', 
                      fontSize: '14px', 
                      outline: 'none', 
                      transition: 'all 0.2s',
                      boxSizing: 'border-box'
                    }}
                    onFocus={(e) => { e.target.style.borderColor = '#6366f1'; e.target.style.boxShadow = '0 0 0 3px rgba(99, 102, 241, 0.1)'; }}
                    onBlur={(e) => { e.target.style.borderColor = '#e2e8f0'; e.target.style.boxShadow = 'none'; }}
                  />
                </div>

                {/* Company */}
                <div>
                  <label style={{ display: 'block', fontSize: '13px', fontWeight: '600', color: '#334155', marginBottom: '8px' }}>Company</label>
                  <input 
                    type="text" 
                    placeholder="Company name" 
                    value={createUserData.company} 
                    onChange={e => setCreateUserData({...createUserData, company: e.target.value})} 
                    style={{ 
                      width: '100%', 
                      padding: '14px 16px', 
                      borderRadius: '12px', 
                      border: '2px solid #e2e8f0', 
                      fontSize: '14px', 
                      outline: 'none', 
                      transition: 'all 0.2s',
                      boxSizing: 'border-box'
                    }}
                    onFocus={(e) => { e.target.style.borderColor = '#6366f1'; e.target.style.boxShadow = '0 0 0 3px rgba(99, 102, 241, 0.1)'; }}
                    onBlur={(e) => { e.target.style.borderColor = '#e2e8f0'; e.target.style.boxShadow = 'none'; }}
                  />
                </div>

                {/* Action Buttons */}
                <div style={{ display: 'flex', gap: '12px', marginTop: '8px', paddingTop: '16px', borderTop: '1px solid #e2e8f0' }}>
                  <button 
                    onClick={() => setShowCreateUserModal(false)} 
                    style={{ 
                      flex: 1, 
                      padding: '14px 20px', 
                      borderRadius: '12px', 
                      border: '2px solid #e2e8f0', 
                      backgroundColor: '#ffffff', 
                      fontSize: '14px', 
                      fontWeight: '600', 
                      color: '#64748b', 
                      cursor: 'pointer',
                      transition: 'all 0.2s'
                    }}
                    onMouseEnter={(e) => { e.target.style.backgroundColor = '#f8fafc'; e.target.style.borderColor = '#cbd5e1'; }}
                    onMouseLeave={(e) => { e.target.style.backgroundColor = '#ffffff'; e.target.style.borderColor = '#e2e8f0'; }}
                  >
                    Cancel
                  </button>
                  <button 
                    onClick={handleCreateUser} 
                    disabled={saving} 
                    style={{ 
                      flex: 1, 
                      padding: '14px 20px', 
                      borderRadius: '12px', 
                      border: 'none', 
                      background: saving ? '#94a3b8' : 'linear-gradient(135deg, #6366f1 0%, #8b5cf6 100%)', 
                      fontSize: '14px', 
                      fontWeight: '600', 
                      color: '#ffffff', 
                      cursor: saving ? 'not-allowed' : 'pointer',
                      boxShadow: saving ? 'none' : '0 4px 14px rgba(99, 102, 241, 0.4)',
                      transition: 'all 0.2s',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '8px'
                    }}
                    onMouseEnter={(e) => { if (!saving) e.target.style.transform = 'translateY(-1px)'; }}
                    onMouseLeave={(e) => { if (!saving) e.target.style.transform = 'translateY(0)'; }}
                  >
                    {saving ? (
                      <>
                        <span style={{ width: '16px', height: '16px', border: '2px solid rgba(255,255,255,0.3)', borderTop: '2px solid #fff', borderRadius: '50%', animation: 'spin 1s linear infinite' }}></span>
                        Creating...
                      </>
                    ) : (
                      'Create User'
                    )}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Toast Notification */}
        {toast.show && (
          <div style={{ position: 'fixed', top: '24px', right: '24px', zIndex: 100, backgroundColor: toast.type === 'error' ? '#fef2f2' : '#ecfdf5', color: toast.type === 'error' ? '#dc2626' : '#16a34a', padding: '16px 24px', borderRadius: '12px', boxShadow: '0 10px 40px rgba(0,0,0,0.15)', border: `2px solid ${toast.type === 'error' ? '#fecaca' : '#a7f3d0'}`, display: 'flex', alignItems: 'center', gap: '12px', maxWidth: '400px', animation: 'slideIn 0.3s ease-out' }}>
            <span style={{ fontSize: '20px' }}>{toast.type === 'error' ? '❌' : '✓'}</span>
            <span style={{ fontSize: '14px', fontWeight: '600' }}>{toast.message}</span>
          </div>
        )}

        {/* Global Styles */}
        <style dangerouslySetInnerHTML={{ __html: `
          @keyframes slideIn { from { transform: translateX(100%); opacity: 0; } to { transform: translateX(0); opacity: 1; } }
          @keyframes spin { to { transform: rotate(360deg); } }
        `}} />
      </div>
    </div>
  );
};

export default Profile;
