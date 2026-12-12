import React, { useState, useEffect } from 'react';
import api from '../services/api';
import PublicationPanel from '../components/PublicationPanel';
import Header from '../components/Header';

const Settings = () => {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [contentVersion, setContentVersion] = useState(null);
  const [toast, setToast] = useState(null);
  const [formData, setFormData] = useState({
    agencyName: '',
    agencyAddress: '',
    supportEmail: '',
    gstNumber: '',
    logoUrl: '',
    phoneNumber: '',
    websiteUrl: '',
    whatsappNumber: '',
    planInquiryWhatsApp: '',
    planInquiryWhatsAppEnabled: false,
    upiId: '',
    upiPayeeName: 'Go Viral Ads',
    upiEnabled: false,
    socialLinks: { facebook: '', instagram: '', twitter: '', linkedin: '', youtube: '' },
    downloadApp: { enabled: false, url: '' },
    subscriptionReminders: {
      enabled: true,
      beforeExpiry: { enabled: true, days: [7, 3, 1] },
      afterExpiry: { enabled: true, days: [1, 3, 7] },
      inAppEnabled: true,
      emailEnabled: true,
      messages: {
        beforeExpiry: { inAppTitle: '', inAppMessage: '', emailSubject: '', emailBody: '' },
        afterExpiry: { inAppTitle: '', inAppMessage: '', emailSubject: '', emailBody: '' },
      },
    },
  });
  const [previewModal, setPreviewModal] = useState(null); // { direction, type } e.g. { direction: 'before', type: 'inapp' }
  // Last persisted Download App config, so the form can show what the public website
  // footer is actually serving right now (not just what is typed in the input).
  const [savedDownloadApp, setSavedDownloadApp] = useState({ enabled: false, url: '' });

  useEffect(() => {
    fetchSettings();
  }, []);

  // Auto-dismiss toast
  useEffect(() => {
    if (toast) {
      const timer = setTimeout(() => setToast(null), 4000);
      return () => clearTimeout(timer);
    }
  }, [toast]);

  const fetchSettings = async () => {
    try {
      setLoading(true);
      const res = await api.get('/admin/settings');
      const review = await api.get('/admin/publication/identity/global').catch(() => null);
      setContentVersion(review?.data?.version || null);
      res.data.settings = { ...res.data.settings, ...(review?.data?.draft?.values || {}) };
      setFormData({
        agencyName: res.data.settings.agencyName || '',
        agencyAddress: res.data.settings.agencyAddress || '',
        supportEmail: res.data.settings.supportEmail || '',
        gstNumber: res.data.settings.gstNumber || '',
        logoUrl: res.data.settings.logoUrl || '',
        phoneNumber: res.data.settings.phoneNumber || '',
        websiteUrl: res.data.settings.websiteUrl || '',
        whatsappNumber: res.data.settings.whatsappNumber || '',
        planInquiryWhatsApp: res.data.settings.planInquiryWhatsApp || '',
        planInquiryWhatsAppEnabled: Boolean(res.data.settings.planInquiryWhatsAppEnabled),
        upiId: res.data.settings.upiId || '',
        upiPayeeName: res.data.settings.upiPayeeName || 'Go Viral Ads',
        upiEnabled: Boolean(res.data.settings.upiEnabled),
        socialLinks: {
          facebook: res.data.settings.socialLinks?.facebook || '',
          instagram: res.data.settings.socialLinks?.instagram || '',
          twitter: res.data.settings.socialLinks?.twitter || '',
          linkedin: res.data.settings.socialLinks?.linkedin || '',
          youtube: res.data.settings.socialLinks?.youtube || '',
        },
        downloadApp: {
          enabled: Boolean(res.data.settings.downloadApp?.enabled),
          url: res.data.settings.downloadApp?.url || '',
        },
        subscriptionReminders: {
          ...(res.data.settings.subscriptionReminders || {
            enabled: true,
            beforeExpiry: { enabled: true, days: [7, 3, 1] },
            afterExpiry: { enabled: true, days: [1, 3, 7] },
            inAppEnabled: true,
            emailEnabled: true,
          }),
          messages: {
            beforeExpiry: { inAppTitle: '', inAppMessage: '', emailSubject: '', emailBody: '', ...(res.data.settings.subscriptionReminders?.messages?.beforeExpiry || {}) },
            afterExpiry: { inAppTitle: '', inAppMessage: '', emailSubject: '', emailBody: '', ...(res.data.settings.subscriptionReminders?.messages?.afterExpiry || {}) },
          },
        },
      });
      setSavedDownloadApp({
        enabled: Boolean(res.data.settings.downloadApp?.enabled),
        url: res.data.settings.downloadApp?.url || '',
      });
    } catch (err) {
      setToast({ type: 'error', message: 'Failed to load settings' });
    } finally {
      setLoading(false);
    }
  };

  // Mirrors the backend rule in src/routes/admin.js: empty is allowed ("not configured
  // yet"), anything else must be an absolute http/https URL.
  const isValidDownloadAppUrl = (value) => {
    const url = String(value || '').trim();
    if (url === '') return true;
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  };

  const handleSave = async () => {
    if (!isValidDownloadAppUrl(formData.downloadApp.url)) {
      setToast({ type: 'error', message: 'Download App URL must start with http:// or https://' });
      return;
    }
    const inquiryDigits = String(formData.planInquiryWhatsApp || '').replace(/[^0-9]/g, '');
    if (inquiryDigits.length < 7 || inquiryDigits.length > 15) {
      setToast({ type: 'error', message: 'Plan Inquiry WhatsApp Number must be a valid phone number (7-15 digits)' });
      return;
    }
    // Mirrors the backend VPA rule in src/routes/admin.js.
    const upiIdValue = String(formData.upiId || '').trim();
    if (upiIdValue && !/^[a-zA-Z0-9._-]{2,256}@[a-zA-Z]{2,64}$/.test(upiIdValue)) {
      setToast({ type: 'error', message: 'UPI ID must be a valid VPA (e.g. yourname@bank)' });
      return;
    }
    if (formData.upiEnabled && !upiIdValue) {
      setToast({ type: 'error', message: 'Enter a UPI ID before enabling UPI recharge' });
      return;
    }
    try {
      setSaving(true);
      const res = await api.patch('/admin/settings', { ...formData, _contentVersion: contentVersion });
      setContentVersion(res.data.settings?.updatedAt || null);
      setSavedDownloadApp({
        enabled: Boolean(res.data.settings?.downloadApp?.enabled),
        url: res.data.settings?.downloadApp?.url || '',
      });
      window.dispatchEvent(new Event('content-draft-saved'));
      setToast({ type: 'success', message: 'Public identity saved as draft. Operational settings saved. Review before publication.' });
    } catch (err) {
      setToast({ type: 'error', message: err.response?.data?.error || 'Failed to save settings' });
    } finally {
      setSaving(false);
    }
  };

  const handleChange = (field, value) => {
    setFormData(prev => ({ ...prev, [field]: value }));
  };

  const handleSocialChange = (platform, value) => {
    setFormData(prev => ({ ...prev, socialLinks: { ...prev.socialLinks, [platform]: value } }));
  };

  const handleDownloadAppChange = (field, value) => {
    setFormData(prev => ({ ...prev, downloadApp: { ...prev.downloadApp, [field]: value } }));
  };

  // Helper: update a message template field
  const handleMsgChange = (direction, field, value) => {
    setFormData(prev => ({
      ...prev,
      subscriptionReminders: {
        ...prev.subscriptionReminders,
        messages: {
          ...prev.subscriptionReminders.messages,
          [direction]: { ...prev.subscriptionReminders.messages[direction], [field]: value },
        },
      },
    }));
  };

  // Default message templates (exact existing production text)
  const DEFAULT_MESSAGES = {
    before: {
      inAppTitle_0: 'Your plan expires today',
      inAppTitle: 'Your plan expires in [DAYS] day(s)',
      inAppMessage_0: 'Your plan "[PLAN_NAME]" expires today. Renew now to avoid interruption.',
      inAppMessage: 'Your plan "[PLAN_NAME]" expires in [DAYS] day(s) ([EXPIRY_DATE]). Renew now to continue uninterrupted service.',
      emailSubject: '\u23f3 Your Plan is Expiring Soon \u2014 Go Viral Ads',
      emailBody: 'Your plan "[PLAN_NAME]" expires in [DAYS] day(s) ([EXPIRY_DATE]). Renew now to continue uninterrupted service.',
    },
    after: {
      inAppTitle_0: 'Your plan has expired',
      inAppTitle: 'Your plan expired [DAYS] day(s) ago',
      inAppMessage_0: 'Your plan "[PLAN_NAME]" has expired ([EXPIRY_DATE]). Renew now to restore your credits.',
      inAppMessage: 'Your plan "[PLAN_NAME]" expired [DAYS] day(s) ago ([EXPIRY_DATE]). Renew now to restore your credits.',
      emailSubject: '\u23f3 Your Plan is Expiring Soon \u2014 Go Viral Ads',
      emailBody: 'Your plan "[PLAN_NAME]" expired [DAYS] day(s) ago ([EXPIRY_DATE]). Renew now to restore your credits.',
    },
  };

  // Sample data for preview
  const SAMPLE = { clientName: 'Rahul', planName: 'Pro 25K', expiryDate: '30 Aug 2026', credits: '25,000', days: '7', renewUrl: 'https://goviralads.com/wallet?scrollToSubscription=true' };
  const resolvePreview = (tpl) => {
    if (!tpl) return '';
    return tpl.replace(/\[CLIENT_NAME\]/g, SAMPLE.clientName).replace(/\[PLAN_NAME\]/g, SAMPLE.planName)
      .replace(/\[EXPIRY_DATE\]/g, SAMPLE.expiryDate).replace(/\[CREDITS\]/g, SAMPLE.credits)
      .replace(/\[DAYS\]/g, SAMPLE.days).replace(/\[RENEW_URL\]/g, SAMPLE.renewUrl);
  };

  if (loading) {
    return (
      <div style={{ minHeight: '100vh', backgroundColor: '#f8fafc' }}>
        <Header />
        <div style={{ padding: '24px', maxWidth: '800px', margin: '0 auto' }}>
          <div style={{ display: 'flex', justifyContent: 'center', padding: '60px' }}>
            <div style={{ width: '40px', height: '40px', border: '3px solid #e2e8f0', borderTopColor: '#6366f1', borderRadius: '50%', animation: 'spin 1s linear infinite' }} />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div style={{ minHeight: '100vh', backgroundColor: '#f8fafc' }}>
      <Header />
      <PublicationPanel kind="identity" id="global" />
      
      {/* Toast */}
      {toast && (
        <div style={{
          position: 'fixed', top: '80px', right: '20px', zIndex: 9999,
          padding: '14px 20px', borderRadius: '12px',
          backgroundColor: toast.type === 'success' ? '#dcfce7' : '#fee2e2',
          color: toast.type === 'success' ? '#15803d' : '#dc2626',
          fontWeight: '600', fontSize: '14px',
          boxShadow: '0 4px 12px rgba(0,0,0,0.15)'
        }}>
          {toast.type === 'success' ? '✓' : '✕'} {toast.message}
        </div>
      )}
      
      <div style={{ padding: '24px', maxWidth: '800px', margin: '0 auto' }}>
        {/* Page Header */}
        <div style={{ marginBottom: '32px' }}>
          <h1 style={{ fontSize: '28px', fontWeight: '800', color: '#0f172a', margin: '0 0 8px 0' }}>
            Agency Settings
          </h1>
          <p style={{ fontSize: '15px', color: '#64748b', margin: 0 }}>
            Configure your agency branding for invoices and receipts
          </p>
        </div>

        {/* Settings Form */}
        <div style={{
          backgroundColor: '#fff', borderRadius: '20px', padding: '32px',
          boxShadow: '0 2px 12px rgba(0,0,0,0.04)', border: '1px solid #e2e8f0'
        }}>
          {/* Agency Name */}
          <div style={{ marginBottom: '24px' }}>
            <label style={{ display: 'block', fontSize: '14px', fontWeight: '600', color: '#334155', marginBottom: '8px' }}>
              Agency Name *
            </label>
            <input
              type="text"
              value={formData.agencyName}
              onChange={(e) => handleChange('agencyName', e.target.value)}
              placeholder="Your Agency Name"
              style={{
                width: '100%', padding: '14px 16px', fontSize: '14px',
                border: '2px solid #e2e8f0', borderRadius: '12px',
                outline: 'none', boxSizing: 'border-box'
              }}
            />
            <p style={{ fontSize: '12px', color: '#94a3b8', margin: '6px 0 0' }}>
              Appears on all invoices and receipts
            </p>
          </div>

          {/* Agency Address */}
          <div style={{ marginBottom: '24px' }}>
            <label style={{ display: 'block', fontSize: '14px', fontWeight: '600', color: '#334155', marginBottom: '8px' }}>
              Agency Address
            </label>
            <textarea
              value={formData.agencyAddress}
              onChange={(e) => handleChange('agencyAddress', e.target.value)}
              placeholder="Full address including city, state, pincode"
              rows={3}
              style={{
                width: '100%', padding: '14px 16px', fontSize: '14px',
                border: '2px solid #e2e8f0', borderRadius: '12px',
                outline: 'none', boxSizing: 'border-box', resize: 'vertical'
              }}
            />
          </div>

          {/* Two Column Layout */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '20px', marginBottom: '24px' }}>
            {/* Support Email */}
            <div>
              <label style={{ display: 'block', fontSize: '14px', fontWeight: '600', color: '#334155', marginBottom: '8px' }}>
                Support Email
              </label>
              <input
                type="email"
                value={formData.supportEmail}
                onChange={(e) => handleChange('supportEmail', e.target.value)}
                placeholder="support@youragency.com"
                style={{
                  width: '100%', padding: '14px 16px', fontSize: '14px',
                  border: '2px solid #e2e8f0', borderRadius: '12px',
                  outline: 'none', boxSizing: 'border-box'
                }}
              />
            </div>

            {/* Phone Number */}
            <div>
              <label style={{ display: 'block', fontSize: '14px', fontWeight: '600', color: '#334155', marginBottom: '8px' }}>
                Phone Number
              </label>
              <input
                type="tel"
                value={formData.phoneNumber}
                onChange={(e) => handleChange('phoneNumber', e.target.value)}
                placeholder="+91 98765 43210"
                style={{
                  width: '100%', padding: '14px 16px', fontSize: '14px',
                  border: '2px solid #e2e8f0', borderRadius: '12px',
                  outline: 'none', boxSizing: 'border-box'
                }}
              />
            </div>
          </div>

          {/* GST Number */}
          <div style={{ marginBottom: '24px' }}>
            <label style={{ display: 'block', fontSize: '14px', fontWeight: '600', color: '#334155', marginBottom: '8px' }}>
              GST Number (Optional)
            </label>
            <input
              type="text"
              value={formData.gstNumber}
              onChange={(e) => handleChange('gstNumber', e.target.value.toUpperCase())}
              placeholder="22AAAAA0000A1Z5"
              style={{
                width: '100%', padding: '14px 16px', fontSize: '14px',
                border: '2px solid #e2e8f0', borderRadius: '12px',
                outline: 'none', boxSizing: 'border-box', textTransform: 'uppercase'
              }}
            />
            <p style={{ fontSize: '12px', color: '#94a3b8', margin: '6px 0 0' }}>
              Will be displayed on tax invoices if provided
            </p>
          </div>

          {/* Logo URL */}
          <div style={{ marginBottom: '24px' }}>
            <label style={{ display: 'block', fontSize: '14px', fontWeight: '600', color: '#334155', marginBottom: '8px' }}>
              Logo URL
            </label>
            <input
              type="url"
              value={formData.logoUrl}
              onChange={(e) => handleChange('logoUrl', e.target.value)}
              placeholder="https://yourdomain.com/logo.png"
              style={{
                width: '100%', padding: '14px 16px', fontSize: '14px',
                border: '2px solid #e2e8f0', borderRadius: '12px',
                outline: 'none', boxSizing: 'border-box'
              }}
            />
            <p style={{ fontSize: '12px', color: '#94a3b8', margin: '6px 0 0' }}>
              Recommended size: 200x60 pixels, PNG or JPG format
            </p>
            {formData.logoUrl && (
              <div style={{ marginTop: '12px', padding: '16px', backgroundColor: '#f8fafc', borderRadius: '12px' }}>
                <p style={{ fontSize: '12px', color: '#64748b', marginBottom: '8px' }}>Preview:</p>
                <img 
                  src={formData.logoUrl} 
                  alt="Logo preview" 
                  style={{ maxHeight: '60px', maxWidth: '200px', objectFit: 'contain' }}
                  onError={(e) => { e.target.style.display = 'none'; }}
                />
              </div>
            )}
          </div>

          {/* Website URL */}
          <div style={{ marginBottom: '24px' }}>
            <label style={{ display: 'block', fontSize: '14px', fontWeight: '600', color: '#334155', marginBottom: '8px' }}>
              Website URL
            </label>
            <input
              type="url"
              value={formData.websiteUrl}
              onChange={(e) => handleChange('websiteUrl', e.target.value)}
              placeholder="https://youragency.com"
              style={{
                width: '100%', padding: '14px 16px', fontSize: '14px',
                border: '2px solid #e2e8f0', borderRadius: '12px',
                outline: 'none', boxSizing: 'border-box'
              }}
            />
          </div>

          {/* WhatsApp Number */}
          <div style={{ marginBottom: '24px' }}>
            <label style={{ display: 'block', fontSize: '14px', fontWeight: '600', color: '#334155', marginBottom: '8px' }}>
              WhatsApp Number
            </label>
            <input
              type="tel"
              value={formData.whatsappNumber}
              onChange={(e) => handleChange('whatsappNumber', e.target.value)}
              placeholder="+91 98765 43210"
              style={{
                width: '100%', padding: '14px 16px', fontSize: '14px',
                border: '2px solid #e2e8f0', borderRadius: '12px',
                outline: 'none', boxSizing: 'border-box'
              }}
            />
          </div>

          {/* Plan Inquiry WhatsApp Number — powers the marketplace "Inquire on WhatsApp" buttons */}
          <div style={{ marginBottom: '24px' }}>
            <label style={{ display: 'block', fontSize: '14px', fontWeight: '600', color: '#334155', marginBottom: '8px' }}>
              Plan Inquiry WhatsApp Number
            </label>
            <input
              type="tel"
              value={formData.planInquiryWhatsApp}
              onChange={(e) => handleChange('planInquiryWhatsApp', e.target.value)}
              placeholder="9773643293"
              style={{
                width: '100%', padding: '14px 16px', fontSize: '14px',
                border: '2px solid #e2e8f0', borderRadius: '12px',
                outline: 'none', boxSizing: 'border-box'
              }}
            />
            <p style={{ margin: '8px 0 0', fontSize: '12px', color: '#64748b', lineHeight: 1.5 }}>
              Used by the “Inquire on WhatsApp” buttons on the public Plans list and Plan detail pages. Include the country code (digits only, e.g. 9773643293).
            </p>
          </div>

          {/* Plan Inquiry WhatsApp visibility toggle — OFF by default so Plan Support Chat is the primary channel */}
          <div style={{ marginBottom: '24px' }}>
            <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', cursor: 'pointer' }}>
              <span>
                <span style={{ display: 'block', fontSize: '14px', fontWeight: '600', color: '#334155' }}>
                  Show “Inquire on WhatsApp” buttons
                </span>
                <span style={{ display: 'block', fontSize: '12px', color: '#64748b', lineHeight: 1.5, marginTop: '4px' }}>
                  When OFF (default), the WhatsApp inquiry buttons are hidden on the public Plans list and Plan detail pages, and Plan Support Chat is the primary inquiry option. The number above is preserved either way.
                </span>
              </span>
              <span
                onClick={() => handleChange('planInquiryWhatsAppEnabled', !formData.planInquiryWhatsAppEnabled)}
                role="switch"
                aria-checked={Boolean(formData.planInquiryWhatsAppEnabled)}
                style={{
                  flexShrink: 0, width: '48px', height: '28px', borderRadius: '999px',
                  backgroundColor: formData.planInquiryWhatsAppEnabled ? '#22c55e' : '#cbd5e1',
                  position: 'relative', transition: 'background-color 0.2s', cursor: 'pointer',
                }}
              >
                <span style={{
                  position: 'absolute', top: '3px',
                  left: formData.planInquiryWhatsAppEnabled ? '23px' : '3px',
                  width: '22px', height: '22px', borderRadius: '50%', backgroundColor: '#fff',
                  transition: 'left 0.2s', boxShadow: '0 1px 3px rgba(0,0,0,0.2)',
                }} />
              </span>
            </label>
          </div>

          {/* Social Links */}
          <div style={{ marginBottom: '24px' }}>
            <label style={{ display: 'block', fontSize: '14px', fontWeight: '600', color: '#334155', marginBottom: '12px' }}>
              Social Media Links
            </label>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '16px' }}>
              {[
                { key: 'facebook', label: 'Facebook', placeholder: 'https://facebook.com/yourpage' },
                { key: 'instagram', label: 'Instagram', placeholder: 'https://instagram.com/yourhandle' },
                { key: 'twitter', label: 'Twitter / X', placeholder: 'https://twitter.com/yourhandle' },
                { key: 'linkedin', label: 'LinkedIn', placeholder: 'https://linkedin.com/company/yourcompany' },
                { key: 'youtube', label: 'YouTube', placeholder: 'https://youtube.com/@yourchannel' },
              ].map(social => (
                <div key={social.key}>
                  <label style={{ display: 'block', fontSize: '12px', fontWeight: '600', color: '#64748b', marginBottom: '6px' }}>
                    {social.label}
                  </label>
                  <input
                    type="url"
                    value={formData.socialLinks[social.key]}
                    onChange={(e) => handleSocialChange(social.key, e.target.value)}
                    placeholder={social.placeholder}
                    style={{
                      width: '100%', padding: '12px 14px', fontSize: '13px',
                      border: '2px solid #e2e8f0', borderRadius: '10px',
                      outline: 'none', boxSizing: 'border-box'
                    }}
                  />
                </div>
              ))}
            </div>
          </div>

          {/* Download App — public website footer link, managed beside the social icons */}
          <div style={{ marginBottom: '24px', padding: '20px', backgroundColor: '#eef2ff', borderRadius: '16px', border: '2px solid #c7d2fe' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', gap: '12px', flexWrap: 'wrap' }}>
              <h3 style={{ fontSize: '15px', fontWeight: '700', color: '#3730a3', margin: 0 }}>
                📱 Download App Link
              </h3>
              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' }}>
                <span style={{ fontSize: '13px', fontWeight: '600', color: formData.downloadApp.enabled ? '#15803d' : '#94a3b8' }}>
                  {formData.downloadApp.enabled ? 'Enabled' : 'Disabled'}
                </span>
                <input
                  type="checkbox"
                  checked={formData.downloadApp.enabled}
                  onChange={(e) => handleDownloadAppChange('enabled', e.target.checked)}
                  style={{ width: '18px', height: '18px', accentColor: '#6366f1', cursor: 'pointer' }}
                />
              </label>
            </div>

            <p style={{ fontSize: '12px', color: '#475569', margin: '0 0 14px 0', lineHeight: 1.6 }}>
              Shows a Download App icon in the <strong>goviralads.com</strong> footer, beside the social
              media links above. It appears on the website only when it is enabled <em>and</em> a valid
              http/https URL is saved. The destination is never hardcoded — paste the Google Play
              Store listing here once the app is published.
            </p>

            <div>
              <label style={{ display: 'block', fontSize: '12px', fontWeight: '600', color: '#64748b', marginBottom: '6px' }}>
                Destination URL
              </label>
              <input
                type="url"
                value={formData.downloadApp.url}
                onChange={(e) => handleDownloadAppChange('url', e.target.value)}
                placeholder="https://play.google.com/store/apps/details?id=com.yourcompany.app"
                style={{
                  width: '100%', padding: '12px 14px', fontSize: '13px',
                  border: formData.downloadApp.url && !isValidDownloadAppUrl(formData.downloadApp.url) ? '2px solid #ef4444' : '2px solid #e2e8f0',
                  borderRadius: '10px', outline: 'none', boxSizing: 'border-box',
                  backgroundColor: '#fff'
                }}
              />
              {formData.downloadApp.url && !isValidDownloadAppUrl(formData.downloadApp.url) && (
                <p style={{ fontSize: '12px', color: '#dc2626', fontWeight: '600', margin: '6px 0 0 0' }}>
                  ✗ Must be a valid URL starting with http:// or https://
                </p>
              )}
              {formData.downloadApp.enabled && !formData.downloadApp.url.trim() && (
                <p style={{ fontSize: '12px', color: '#b45309', fontWeight: '600', margin: '6px 0 0 0' }}>
                  ⚠ Enabled with no URL — the footer link stays hidden until a URL is saved.
                </p>
              )}
            </div>

            {/* Currently persisted state, so the admin can see what the footer is serving */}
            <div style={{ marginTop: '14px', padding: '12px 14px', backgroundColor: '#fff', borderRadius: '10px', border: '1px solid #e2e8f0' }}>
              <p style={{ fontSize: '11px', fontWeight: '700', color: '#64748b', textTransform: 'uppercase', letterSpacing: '0.05em', margin: '0 0 6px 0' }}>
                Currently saved
              </p>
              {savedDownloadApp.enabled && savedDownloadApp.url ? (
                <>
                  <p style={{ fontSize: '13px', color: '#15803d', fontWeight: '600', margin: '0 0 2px 0' }}>
                    ● Live — visible in the website footer
                  </p>
                  <a
                    href={savedDownloadApp.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{ fontSize: '12px', color: '#6366f1', wordBreak: 'break-all' }}
                  >
                    {savedDownloadApp.url}
                  </a>
                </>
              ) : (
                <p style={{ fontSize: '13px', color: '#94a3b8', fontWeight: '600', margin: 0 }}>
                  ○ Hidden — not visible in the website footer
                </p>
              )}
              <p style={{ fontSize: '11px', color: '#94a3b8', margin: '6px 0 0 0' }}>
                Applies to the public website after you press Save Settings.
              </p>
            </div>
          </div>

          {/* Subscription Reminders */}
          <div style={{ marginBottom: '24px', padding: '20px', backgroundColor: '#faf5ff', borderRadius: '16px', border: '2px solid #e9d5ff' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
              <h3 style={{ fontSize: '15px', fontWeight: '700', color: '#6b21a8', margin: 0 }}>
                ⏳ Subscription Reminders
              </h3>
              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' }}>
                <span style={{ fontSize: '13px', fontWeight: '600', color: formData.subscriptionReminders.enabled ? '#15803d' : '#94a3b8' }}>
                  {formData.subscriptionReminders.enabled ? 'Enabled' : 'Disabled'}
                </span>
                <input
                  type="checkbox"
                  checked={formData.subscriptionReminders.enabled}
                  onChange={(e) => setFormData(prev => ({
                    ...prev,
                    subscriptionReminders: { ...prev.subscriptionReminders, enabled: e.target.checked }
                  }))}
                  style={{ width: '18px', height: '18px', accentColor: '#6366f1', cursor: 'pointer' }}
                />
              </label>
            </div>

            {formData.subscriptionReminders.enabled && (
              <>
                {/* Before Expiry */}
                <div style={{ marginBottom: '16px', padding: '14px', backgroundColor: '#fff', borderRadius: '12px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
                    <span style={{ fontSize: '13px', fontWeight: '700', color: '#334155' }}>Before Expiry</span>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                      <span style={{ fontSize: '12px', color: formData.subscriptionReminders.beforeExpiry.enabled ? '#15803d' : '#94a3b8' }}>
                        {formData.subscriptionReminders.beforeExpiry.enabled ? 'ON' : 'OFF'}
                      </span>
                      <input
                        type="checkbox"
                        checked={formData.subscriptionReminders.beforeExpiry.enabled}
                        onChange={(e) => setFormData(prev => ({
                          ...prev,
                          subscriptionReminders: {
                            ...prev.subscriptionReminders,
                            beforeExpiry: { ...prev.subscriptionReminders.beforeExpiry, enabled: e.target.checked }
                          }
                        }))}
                        style={{ width: '16px', height: '16px', accentColor: '#6366f1', cursor: 'pointer' }}
                      />
                    </label>
                  </div>
                  {formData.subscriptionReminders.beforeExpiry.enabled && (
                    <div>
                      <label style={{ display: 'block', fontSize: '11px', color: '#64748b', marginBottom: '6px' }}>
                        Reminder Days (comma-separated, e.g. 7,3,1)
                      </label>
                      <input
                        type="text"
                        value={(formData.subscriptionReminders.beforeExpiry.days || []).join(', ')}
                        onChange={(e) => {
                          const raw = e.target.value;
                          const days = raw.split(',').map(s => parseInt(s.trim(), 10)).filter(d => Number.isInteger(d) && d >= 0);
                          setFormData(prev => ({
                            ...prev,
                            subscriptionReminders: {
                              ...prev.subscriptionReminders,
                              beforeExpiry: { ...prev.subscriptionReminders.beforeExpiry, days }
                            }
                          }));
                        }}
                        placeholder="7, 3, 1"
                        style={{
                          width: '100%', padding: '10px 12px', fontSize: '13px',
                          border: '2px solid #e9d5ff', borderRadius: '8px',
                          outline: 'none', boxSizing: 'border-box'
                        }}
                      />
                    </div>
                  )}
                </div>

                {/* After Expiry */}
                <div style={{ marginBottom: '16px', padding: '14px', backgroundColor: '#fff', borderRadius: '12px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
                    <span style={{ fontSize: '13px', fontWeight: '700', color: '#334155' }}>After Expiry</span>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                      <span style={{ fontSize: '12px', color: formData.subscriptionReminders.afterExpiry.enabled ? '#15803d' : '#94a3b8' }}>
                        {formData.subscriptionReminders.afterExpiry.enabled ? 'ON' : 'OFF'}
                      </span>
                      <input
                        type="checkbox"
                        checked={formData.subscriptionReminders.afterExpiry.enabled}
                        onChange={(e) => setFormData(prev => ({
                          ...prev,
                          subscriptionReminders: {
                            ...prev.subscriptionReminders,
                            afterExpiry: { ...prev.subscriptionReminders.afterExpiry, enabled: e.target.checked }
                          }
                        }))}
                        style={{ width: '16px', height: '16px', accentColor: '#6366f1', cursor: 'pointer' }}
                      />
                    </label>
                  </div>
                  {formData.subscriptionReminders.afterExpiry.enabled && (
                    <div>
                      <label style={{ display: 'block', fontSize: '11px', color: '#64748b', marginBottom: '6px' }}>
                        Reminder Days (comma-separated, e.g. 1,3,7)
                      </label>
                      <input
                        type="text"
                        value={(formData.subscriptionReminders.afterExpiry.days || []).join(', ')}
                        onChange={(e) => {
                          const raw = e.target.value;
                          const days = raw.split(',').map(s => parseInt(s.trim(), 10)).filter(d => Number.isInteger(d) && d >= 0);
                          setFormData(prev => ({
                            ...prev,
                            subscriptionReminders: {
                              ...prev.subscriptionReminders,
                              afterExpiry: { ...prev.subscriptionReminders.afterExpiry, days }
                            }
                          }));
                        }}
                        placeholder="1, 3, 7"
                        style={{
                          width: '100%', padding: '10px 12px', fontSize: '13px',
                          border: '2px solid #e9d5ff', borderRadius: '8px',
                          outline: 'none', boxSizing: 'border-box'
                        }}
                      />
                    </div>
                  )}
                </div>

                {/* Channel Toggles */}
                <div style={{ display: 'flex', gap: '24px' }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={formData.subscriptionReminders.inAppEnabled}
                      onChange={(e) => setFormData(prev => ({
                        ...prev,
                        subscriptionReminders: { ...prev.subscriptionReminders, inAppEnabled: e.target.checked }
                      }))}
                      style={{ width: '16px', height: '16px', accentColor: '#6366f1', cursor: 'pointer' }}
                    />
                    <span style={{ fontSize: '13px', fontWeight: '600', color: '#334155' }}>In-App Notifications</span>
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={formData.subscriptionReminders.emailEnabled}
                      onChange={(e) => setFormData(prev => ({
                        ...prev,
                        subscriptionReminders: { ...prev.subscriptionReminders, emailEnabled: e.target.checked }
                      }))}
                      style={{ width: '16px', height: '16px', accentColor: '#6366f1', cursor: 'pointer' }}
                    />
                    <span style={{ fontSize: '13px', fontWeight: '600', color: '#334155' }}>Email Reminders</span>
                  </label>
                </div>

                {/* Message Templates */}
                <div style={{ marginTop: '20px', padding: '16px', backgroundColor: '#fff', borderRadius: '12px', border: '1px solid #e9d5ff' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
                    <span style={{ fontSize: '13px', fontWeight: '700', color: '#6b21a8' }}>Message Templates</span>
                    <span style={{ fontSize: '10px', color: '#94a3b8' }}>Custom text is optional — leave empty to use defaults</span>
                  </div>
                  <div style={{ fontSize: '11px', color: '#64748b', marginBottom: '14px', padding: '8px 10px', backgroundColor: '#f8fafc', borderRadius: '8px' }}>
                    <strong>Placeholders:</strong> [CLIENT_NAME] [PLAN_NAME] [EXPIRY_DATE] [CREDITS] [DAYS] [RENEW_URL]
                  </div>

                  {['before', 'after'].map(dir => {
                    const dirKey = dir === 'before' ? 'beforeExpiry' : 'afterExpiry';
                    const msgs = formData.subscriptionReminders.messages?.[dirKey] || {};
                    const defaults = DEFAULT_MESSAGES[dir];
                    return (
                      <div key={dir} style={{ marginBottom: dir === 'before' ? '16px' : '0' }}>
                        <div style={{ fontSize: '12px', fontWeight: '700', color: '#334155', marginBottom: '8px' }}>
                          {dir === 'before' ? 'Before Expiry' : 'After Expiry'} Messages
                        </div>
                        {[
                          { field: 'inAppTitle', label: 'In-App Title', rows: 1 },
                          { field: 'inAppMessage', label: 'In-App Message', rows: 2 },
                          { field: 'emailSubject', label: 'Email Subject', rows: 1 },
                          { field: 'emailBody', label: 'Email Body Text', rows: 3 },
                        ].map(({ field, label, rows }) => {
                          const val = msgs[field] || '';
                          const isDefault = !val;
                          return (
                            <div key={field} style={{ marginBottom: '10px' }}>
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
                                <label style={{ fontSize: '11px', fontWeight: '600', color: '#475569' }}>
                                  {label}
                                  {isDefault && <span style={{ color: '#94a3b8', fontWeight: '400', marginLeft: '6px' }}>(using default)</span>}
                                </label>
                                <div style={{ display: 'flex', gap: '6px' }}>
                                  <button type="button" onClick={() => setPreviewModal({ direction: dir, field, label })}
                                    style={{ fontSize: '10px', padding: '2px 8px', background: '#ede9fe', color: '#6b21a8', border: 'none', borderRadius: '6px', cursor: 'pointer', fontWeight: '600' }}>
                                    Preview
                                  </button>
                                  {!isDefault && (
                                    <button type="button" onClick={() => handleMsgChange(dirKey, field, '')}
                                      style={{ fontSize: '10px', padding: '2px 8px', background: '#fee2e2', color: '#dc2626', border: 'none', borderRadius: '6px', cursor: 'pointer', fontWeight: '600' }}>
                                      Reset
                                    </button>
                                  )}
                                </div>
                              </div>
                              {rows === 1 ? (
                                <input type="text" value={val} onChange={(e) => handleMsgChange(dirKey, field, e.target.value)}
                                  placeholder={defaults[field]}
                                  style={{ width: '100%', padding: '8px 10px', fontSize: '12px', border: '1.5px solid #e2e8f0', borderRadius: '8px', outline: 'none', boxSizing: 'border-box' }} />
                              ) : (
                                <textarea value={val} onChange={(e) => handleMsgChange(dirKey, field, e.target.value)}
                                  placeholder={defaults[field]} rows={rows}
                                  style={{ width: '100%', padding: '8px 10px', fontSize: '12px', border: '1.5px solid #e2e8f0', borderRadius: '8px', outline: 'none', boxSizing: 'border-box', resize: 'vertical', fontFamily: 'inherit' }} />
                              )}
                            </div>
                          );
                        })}
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </div>

          {/* Payment (UPI) */}
          <div style={{ borderTop: '1px solid #e2e8f0', paddingTop: '24px', marginBottom: '24px' }}>
            <h2 style={{ fontSize: '17px', fontWeight: '800', color: '#0f172a', margin: '0 0 6px 0' }}>
              Payment (UPI)
            </h2>
            <p style={{ fontSize: '13px', color: '#64748b', margin: '0 0 18px 0' }}>
              Powers the dynamic UPI QR on the client Wallet recharge screen. Bank credits are still verified manually by an admin — no automatic payment verification.
            </p>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '20px', marginBottom: '18px' }}>
              <div>
                <label style={{ display: 'block', fontSize: '14px', fontWeight: '600', color: '#334155', marginBottom: '8px' }}>
                  UPI ID
                </label>
                <input
                  type="text"
                  value={formData.upiId}
                  onChange={(e) => handleChange('upiId', e.target.value)}
                  placeholder="yourname@bank"
                  style={{
                    width: '100%', padding: '14px 16px', fontSize: '14px',
                    border: '2px solid #e2e8f0', borderRadius: '12px',
                    outline: 'none', boxSizing: 'border-box'
                  }}
                />
                <p style={{ fontSize: '12px', color: '#94a3b8', margin: '6px 0 0' }}>
                  Leave empty to keep manual UTR recharge only.
                </p>
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '14px', fontWeight: '600', color: '#334155', marginBottom: '8px' }}>
                  Payee Name
                </label>
                <input
                  type="text"
                  value={formData.upiPayeeName}
                  onChange={(e) => handleChange('upiPayeeName', e.target.value)}
                  placeholder="Go Viral Ads"
                  maxLength={80}
                  style={{
                    width: '100%', padding: '14px 16px', fontSize: '14px',
                    border: '2px solid #e2e8f0', borderRadius: '12px',
                    outline: 'none', boxSizing: 'border-box'
                  }}
                />
                <p style={{ fontSize: '12px', color: '#94a3b8', margin: '6px 0 0' }}>
                  Shown in the client's UPI app during payment.
                </p>
              </div>
            </div>

            <label style={{ display: 'flex', alignItems: 'center', gap: '10px', fontSize: '14px', fontWeight: '600', color: '#334155', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={formData.upiEnabled}
                onChange={(e) => handleChange('upiEnabled', e.target.checked)}
                style={{ width: '18px', height: '18px', cursor: 'pointer' }}
              />
              Enable UPI recharge (dynamic QR + Pay button)
            </label>
          </div>

          {/* Save Button */}
          <button
            onClick={handleSave}
            disabled={saving || !formData.agencyName.trim()}
            style={{
              width: '100%', padding: '16px 24px',
              background: formData.agencyName.trim() ? 'linear-gradient(135deg, #6366f1 0%, #4f46e5 100%)' : '#e2e8f0',
              color: formData.agencyName.trim() ? '#fff' : '#94a3b8',
              fontSize: '15px', fontWeight: '700', borderRadius: '14px', border: 'none',
              cursor: formData.agencyName.trim() && !saving ? 'pointer' : 'not-allowed',
              opacity: saving ? 0.7 : 1, transition: 'all 0.2s',
              boxShadow: formData.agencyName.trim() ? '0 4px 14px rgba(99, 102, 241, 0.4)' : 'none'
            }}
          >
            {saving ? 'Saving...' : 'Save Settings'}
          </button>
        </div>

        {/* Info Card */}
        <div style={{
          marginTop: '24px', padding: '20px', backgroundColor: '#eff6ff',
          borderRadius: '16px', border: '1px solid #bfdbfe'
        }}>
          <h3 style={{ fontSize: '14px', fontWeight: '700', color: '#1e40af', margin: '0 0 8px 0' }}>
            💡 Where these settings appear
          </h3>
          <ul style={{ fontSize: '13px', color: '#3b82f6', margin: 0, paddingLeft: '20px', lineHeight: 1.8 }}>
            <li>Invoice headers and footers</li>
            <li>Payment receipts</li>
            <li>Task completion receipts</li>
            <li>Email notifications (if configured)</li>
          </ul>
        </div>
      </div>
      
      {/* Preview Modal */}
      {previewModal && (() => {
        const { direction, field, label } = previewModal;
        const dirKey = direction === 'before' ? 'beforeExpiry' : 'afterExpiry';
        const customVal = formData.subscriptionReminders.messages?.[dirKey]?.[field] || '';
        const defaultVal = DEFAULT_MESSAGES[direction][field] || '';
        const displayVal = customVal || defaultVal;
        const rendered = resolvePreview(displayVal);
        const isEmail = field.startsWith('email');
        return (
          <div style={{ position: 'fixed', inset: 0, backgroundColor: 'rgba(0,0,0,0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 10000 }}
            onClick={() => setPreviewModal(null)}>
            <div style={{ backgroundColor: '#fff', borderRadius: '16px', padding: '24px', maxWidth: '480px', width: '90%', maxHeight: '80vh', overflow: 'auto', boxShadow: '0 20px 60px rgba(0,0,0,0.2)' }}
              onClick={(e) => e.stopPropagation()}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
                <h3 style={{ fontSize: '15px', fontWeight: '700', color: '#0f172a', margin: 0 }}>
                  Preview: {label} ({direction === 'before' ? 'Before Expiry' : 'After Expiry'})
                </h3>
                <button type="button" onClick={() => setPreviewModal(null)}
                  style={{ background: 'none', border: 'none', fontSize: '20px', cursor: 'pointer', color: '#94a3b8', padding: '4px' }}>
                  ✕
                </button>
              </div>
              <div style={{ fontSize: '11px', color: '#64748b', marginBottom: '12px' }}>
                Sample: Client=Rahul, Plan=Pro 25K, Expiry=30 Aug 2026, Credits=25,000, Days=7
              </div>
              {!customVal && (
                <div style={{ fontSize: '11px', color: '#f59e0b', marginBottom: '10px', fontWeight: '600' }}>
                  Showing DEFAULT text (no custom text configured)
                </div>
              )}
              {isEmail && field === 'emailSubject' ? (
                <div style={{ padding: '12px 16px', backgroundColor: '#f8fafc', borderRadius: '10px', fontSize: '14px', fontWeight: '600', color: '#1e293b' }}>
                  {rendered}
                </div>
              ) : isEmail && field === 'emailBody' ? (
                <div style={{ border: '1px solid #e2e8f0', borderRadius: '12px', overflow: 'hidden' }}>
                  <div style={{ background: 'linear-gradient(135deg, #f59e0b, #d97706)', padding: '16px', textAlign: 'center' }}>
                    <span style={{ color: '#fff', fontSize: '16px', fontWeight: '700' }}>⏳ Plan Expiring Soon</span>
                  </div>
                  <div style={{ padding: '16px' }}>
                    <div style={{ background: '#fef3c7', borderRadius: '8px', padding: '10px', marginBottom: '12px' }}>
                      <p style={{ color: '#92400e', fontSize: '13px', fontWeight: '600', margin: '0 0 4px' }}>Pro 25K</p>
                      <p style={{ color: '#92400e', fontSize: '12px', margin: 0 }}>Expires: 30 Aug 2026</p>
                    </div>
                    <p style={{ color: '#475569', fontSize: '13px', lineHeight: 1.6, margin: '0 0 12px' }}>{rendered}</p>
                    <div style={{ display: 'inline-block', padding: '8px 20px', background: 'linear-gradient(135deg, #f59e0b, #d97706)', color: '#fff', borderRadius: '8px', fontWeight: '700', fontSize: '13px' }}>🔄 Renew Plan</div>
                  </div>
                </div>
              ) : (
                <div style={{ padding: '14px 16px', backgroundColor: '#f0f9ff', borderRadius: '10px', border: '1px solid #bae6fd' }}>
                  <p style={{ fontSize: '13px', fontWeight: '700', color: '#0f172a', margin: '0 0 4px' }}>
                    {field === 'inAppTitle' ? rendered : (resolvePreview(formData.subscriptionReminders.messages?.[dirKey]?.inAppTitle) || DEFAULT_MESSAGES[direction].inAppTitle)}
                  </p>
                  <p style={{ fontSize: '12px', color: '#475569', margin: 0, lineHeight: 1.5 }}>
                    {field === 'inAppMessage' ? rendered : (resolvePreview(formData.subscriptionReminders.messages?.[dirKey]?.inAppMessage) || DEFAULT_MESSAGES[direction].inAppMessage)}
                  </p>
                </div>
              )}
            </div>
          </div>
        );
      })()}

      <style>{`
        @keyframes spin { to { transform: rotate(360deg); } }
      `}</style>
    </div>
  );
};

export default Settings;
