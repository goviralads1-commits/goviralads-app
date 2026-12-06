import React, { useState, useRef } from 'react';
import api from '../services/api';
import MediaFrame, { planMediaFit, PLAN_MEDIA_HINT, PLAN_MEDIA_BACKGROUND } from './MediaFrame';

/**
 * MediaUploader Component
 * 
 * A clean media uploader with:
 * - File upload for images and animated GIFs (mobile gallery + desktop file picker)
 * - URL input for videos and GIFs
 * - Image/Video/GIF preview
 * - Validation before adding
 */
const MediaUploader = ({ 
  media = [], 
  onChange, 
  maxItems = 4,
  allowVideo = true 
}) => {
  const [urlInput, setUrlInput] = useState('');
  const [mediaType, setMediaType] = useState('image');
  const [isValidating, setIsValidating] = useState(false);
  const [previewUrl, setPreviewUrl] = useState('');
  const [error, setError] = useState('');
  const [uploading, setUploading] = useState(false);
  const inputRef = useRef(null);
  const fileInputRef = useRef(null);
  const videoInputRef = useRef(null);
  const gifInputRef = useRef(null);

  // Detect media type from a URL (animated GIFs are their own type)
  const detectMediaType = (url) => {
    if (/\.gif(\?.*)?$/i.test(url)) return 'gif';

    const videoPatterns = [
      /youtube\.com\/watch/i,
      /youtu\.be\//i,
      /vimeo\.com\//i,
      /\.mp4$/i,
      /\.webm$/i,
      /\.mov$/i
    ];
    return videoPatterns.some(pattern => pattern.test(url)) ? 'video' : 'image';
  };

  // Direct-playable video URL (mp4/webm or Cloudinary video) — safe for inline <video> preview
  const isDirectVideoUrl = (url) => {
    if (!url) return false;
    return /\.(mp4|webm)(\?.*)?$/i.test(url) || /\/video\/upload\//.test(url);
  };

  // Validate image URL
  const validateImageUrl = (url) => {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(true);
      img.onerror = () => resolve(false);
      img.src = url;
      setTimeout(() => resolve(false), 5000); // Timeout after 5s
    });
  };

  // Handle URL input change
  const handleUrlChange = async (e) => {
    const url = e.target.value.trim();
    setUrlInput(url);
    setError('');
    setPreviewUrl('');

    if (!url) return;

    // Auto-detect media type
    const detectedType = detectMediaType(url);
    setMediaType(detectedType);

    // For images and GIFs, validate and show preview
    if ((detectedType === 'image' || detectedType === 'gif') && url.match(/^https?:\/\//)) {
      setIsValidating(true);
      const isValid = await validateImageUrl(url);
      setIsValidating(false);
      
      if (isValid) {
        setPreviewUrl(url);
      } else {
        setError('Could not load image. Check the URL.');
      }
    } else if (detectedType === 'video') {
      setPreviewUrl(url);
    }
  };

  // Handle paste event
  const handlePaste = (e) => {
    const pastedText = e.clipboardData.getData('text');
    if (pastedText && pastedText.match(/^https?:\/\//)) {
      e.preventDefault();
      handleUrlChange({ target: { value: pastedText } });
    }
  };

  // Auto-add on blur if valid URL exists
  const handleBlur = (e) => {
    e.target.style.borderColor = '#e2e8f0';
    if (urlInput && urlInput.match(/^https?:\/\//) && media.length < maxItems) {
      handleAdd();
    }
  };

  // Add media item
  const handleAdd = () => {
    if (!urlInput || media.length >= maxItems) return;
    
    const newItem = {
      type: mediaType,
      url: urlInput.trim()
    };
    
    onChange([...media, newItem]);
    setUrlInput('');
    setPreviewUrl('');
    setMediaType('image');
    setError('');
  };

  // Switch add-mode without carrying a half-typed URL into the new mode
  const switchMediaType = (nextType) => {
    setMediaType(nextType);
    setUrlInput('');
    setPreviewUrl('');
    setError('');
  };

  // Remove media item
  const handleRemove = (index) => {
    const updated = media.filter((_, i) => i !== index);
    onChange(updated);
  };

  // Handle image file upload
  const handleFileUpload = async (file) => {
    if (!file) return;
    
    // Validate file type
    const allowedTypes = ['image/jpeg', 'image/png', 'image/webp'];
    if (!allowedTypes.includes(file.type)) {
      setError('Invalid file type. Only JPG, PNG, WebP allowed.');
      return;
    }
    
    // Validate file size (5MB)
    if (file.size > 5 * 1024 * 1024) {
      setError('File too large. Maximum 5MB allowed.');
      return;
    }
    
    setUploading(true);
    setError('');
    
    try {
      const formData = new FormData();
      formData.append('image', file);
      
      const res = await api.post('/upload/plan-image', formData, {
        headers: { 'Content-Type': 'multipart/form-data' }
      });
      
      console.log('[MediaUploader] Upload response:', res.data);
      
      if (res.data.url) {
        // Prepend API base URL if the returned URL is relative
        const API_BASE_URL = import.meta.env.VITE_API_URL || 'https://api.goviralads.com';
        const fullImageUrl = res.data.url.startsWith('http') 
          ? res.data.url 
          : `${API_BASE_URL}${res.data.url}`;
        
        console.log('[MediaUploader] Full image URL:', fullImageUrl);
        
        const newItem = {
          type: 'image',
          url: fullImageUrl
        };
        onChange([...media, newItem]);
        setMediaType('image');
      }
    } catch (err) {
      console.error('Upload error:', err);
      setError('Upload failed: ' + (err.response?.data?.error || err.message));
    } finally {
      setUploading(false);
    }
  };

  // Handle video file upload (optional Plan explainer video)
  const handleVideoFileUpload = async (file) => {
    if (!file) return;

    // Validate file type (server re-validates via MIME whitelist)
    const allowedTypes = ['video/mp4', 'video/webm'];
    if (!allowedTypes.includes(file.type)) {
      setError('Invalid file type. Only MP4 and WebM videos are allowed.');
      return;
    }

    // Validate file size (50MB — matches server limit)
    if (file.size > 50 * 1024 * 1024) {
      setError('Video too large. Maximum 50MB allowed.');
      return;
    }

    setUploading(true);
    setError('');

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

        onChange([...media, { type: 'video', url: fullVideoUrl }]);
        setMediaType('video');
      }
    } catch (err) {
      console.error('Video upload error:', err);
      setError('Video upload failed: ' + (err.response?.data?.error || err.message));
    } finally {
      setUploading(false);
    }
  };

  // Handle animated GIF file upload (dedicated endpoint, 10MB cap)
  const handleGifFileUpload = async (file) => {
    if (!file) return;

    // Validate file type (server re-validates MIME + GIF magic bytes)
    if (file.type !== 'image/gif') {
      setError('Invalid file type. Only animated GIF files are allowed.');
      return;
    }

    // Validate file size (10MB — matches server limit)
    if (file.size > 10 * 1024 * 1024) {
      setError('GIF too large. Maximum 10MB allowed.');
      return;
    }

    setUploading(true);
    setError('');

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

        onChange([...media, { type: 'gif', url: fullGifUrl }]);
        setMediaType('gif');
      }
    } catch (err) {
      console.error('GIF upload error:', err);
      setError('GIF upload failed: ' + (err.response?.data?.error || err.message));
    } finally {
      setUploading(false);
    }
  };

  // Get YouTube thumbnail
  const getYouTubeThumbnail = (url) => {
    const match = url.match(/(?:youtube\.com\/watch\?v=|youtu\.be\/)([^&]+)/);
    if (match) {
      return `https://img.youtube.com/vi/${match[1]}/mqdefault.jpg`;
    }
    return null;
  };

  const modeLinkStyle = {
    fontSize: '12px',
    color: '#6366f1',
    background: 'none',
    border: 'none',
    cursor: 'pointer',
    textDecoration: 'underline'
  };

  return (
    <div>
      {/* Current Media Grid */}
      {media.length > 0 && (
        <div style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))',
          gap: '12px',
          marginBottom: '16px'
        }}>
          {media.map((item, idx) => (
            <div key={idx} style={{
              position: 'relative',
              borderRadius: '12px',
              border: '2px solid #e2e8f0',
              overflow: 'hidden',
              backgroundColor: '#f8fafc'
            }}>
              {/* Preview — one shared 16:9 frame, identical to the client Plan List/View */}
              <MediaFrame>
                {item.type === 'image' || item.type === 'gif' ? (
                  <img 
                    src={item.url} 
                    alt="" 
                    style={planMediaFit}
                    onError={(e) => e.target.style.display = 'none'}
                  />
                ) : isDirectVideoUrl(item.url) ? (
                  <video
                    src={item.url}
                    muted
                    playsInline
                    preload="metadata"
                    style={planMediaFit}
                  />
                ) : (
                  <div style={{
                    width: '100%',
                    height: '100%',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    backgroundColor: PLAN_MEDIA_BACKGROUND,
                    backgroundImage: getYouTubeThumbnail(item.url) 
                      ? `url(${getYouTubeThumbnail(item.url)})` 
                      : 'none',
                    backgroundSize: 'contain',
                    backgroundRepeat: 'no-repeat',
                    backgroundPosition: 'center'
                  }}>
                    <div style={{
                      width: '40px',
                      height: '40px',
                      borderRadius: '50%',
                      backgroundColor: 'rgba(255,255,255,0.9)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center'
                    }}>
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="#0f172a">
                        <polygon points="5,3 19,12 5,21" />
                      </svg>
                    </div>
                  </div>
                )}
                
                {/* Type badge */}
                <span style={{
                  position: 'absolute',
                  bottom: '6px',
                  left: '6px',
                  padding: '3px 8px',
                  fontSize: '10px',
                  fontWeight: '700',
                  color: '#fff',
                  backgroundColor: item.type === 'video' ? '#7c3aed' : item.type === 'gif' ? '#0ea5e9' : '#3b82f6',
                  borderRadius: '4px',
                  textTransform: 'uppercase'
                }}>
                  {item.type}
                </span>
              </MediaFrame>

              {/* Remove button */}
              <button
                type="button"
                onClick={() => handleRemove(idx)}
                style={{
                  position: 'absolute',
                  top: '6px',
                  right: '6px',
                  width: '24px',
                  height: '24px',
                  borderRadius: '50%',
                  border: 'none',
                  backgroundColor: '#ef4444',
                  color: '#fff',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: '16px',
                  fontWeight: '700',
                  boxShadow: '0 2px 6px rgba(0,0,0,0.2)'
                }}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Add Media Section */}
      {media.length < maxItems && (
        <div style={{
          border: '2px dashed #e2e8f0',
          borderRadius: '12px',
          padding: '20px',
          backgroundColor: '#fafbfc',
          transition: 'all 0.2s'
        }}>
          {/* Hidden file input for image upload */}
          <input
            type="file"
            accept="image/jpeg,image/png,image/webp"
            ref={fileInputRef}
            onChange={(e) => {
              const file = e.target.files[0];
              if (file) handleFileUpload(file);
              e.target.value = ''; // Reset input
            }}
            style={{ display: 'none' }}
          />

          {/* Hidden file input for video upload */}
          <input
            type="file"
            accept="video/mp4,video/webm"
            ref={videoInputRef}
            onChange={(e) => {
              const file = e.target.files[0];
              if (file) handleVideoFileUpload(file);
              e.target.value = ''; // Reset input
            }}
            style={{ display: 'none' }}
          />

          {/* Hidden file input for animated GIF upload */}
          <input
            type="file"
            accept="image/gif"
            ref={gifInputRef}
            onChange={(e) => {
              const file = e.target.files[0];
              if (file) handleGifFileUpload(file);
              e.target.value = ''; // Reset input
            }}
            style={{ display: 'none' }}
          />

          {/* Image Upload Mode */}
          {mediaType === 'image' ? (
            <>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={uploading}
                style={{
                  width: '100%',
                  padding: '16px',
                  fontSize: '14px',
                  fontWeight: '600',
                  color: uploading ? '#94a3b8' : '#6366f1',
                  background: uploading ? '#f1f5f9' : '#fff',
                  border: '2px solid',
                  borderColor: uploading ? '#e2e8f0' : '#6366f1',
                  borderRadius: '10px',
                  cursor: uploading ? 'not-allowed' : 'pointer',
                  transition: 'all 0.2s',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '8px'
                }}
              >
                {uploading ? (
                  <>
                    <span style={{ animation: 'pulse 1s infinite' }}>Uploading...</span>
                  </>
                ) : (
                  <>
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M17 8l-5-5-5 5M12 3v12" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                    <span>Upload Image</span>
                  </>
                )}
              </button>
              <p style={{ 
                fontSize: '11px', 
                color: '#94a3b8', 
                margin: '10px 0 0 0',
                textAlign: 'center'
              }}>
                JPG, PNG, WebP • Max 5MB • 16:9 recommended (1920 × 1080); 1280 × 720 accepted
              </p>
            </>
          ) : (
            /* Video URL Mode */
            <>
              {/* Upload video file or animated GIF */}
              <button
                type="button"
                onClick={() => (mediaType === 'gif' ? gifInputRef.current?.click() : videoInputRef.current?.click())}
                disabled={uploading}
                style={{
                  width: '100%',
                  padding: '14px',
                  marginBottom: '12px',
                  fontSize: '14px',
                  fontWeight: '600',
                  color: uploading ? '#94a3b8' : '#7c3aed',
                  background: uploading ? '#f1f5f9' : '#fff',
                  border: '2px solid',
                  borderColor: uploading ? '#e2e8f0' : '#7c3aed',
                  borderRadius: '10px',
                  cursor: uploading ? 'not-allowed' : 'pointer',
                  transition: 'all 0.2s',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '8px'
                }}
              >
                {uploading ? (
                  <span style={{ animation: 'pulse 1s infinite' }}>{mediaType === 'gif' ? 'Uploading GIF...' : 'Uploading video...'}</span>
                ) : (
                  <>
                    {mediaType === 'gif' ? (
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M17 8l-5-5-5 5M12 3v12" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    ) : (
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <polygon points="23 7 16 12 23 17 23 7" strokeLinecap="round" strokeLinejoin="round" />
                        <rect x="1" y="5" width="15" height="14" rx="2" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    )}
                    <span>{mediaType === 'gif' ? 'Upload Animated GIF (max 10MB)' : 'Upload Plan Video (MP4/WebM)'}</span>
                  </>
                )}
              </button>
              <p style={{
                fontSize: '11px',
                color: '#94a3b8',
                margin: '0 0 12px 0',
                textAlign: 'center',
                lineHeight: 1.5
              }}>
                {mediaType === 'gif'
                  ? `Animated GIF • Max 10MB • ${PLAN_MEDIA_HINT}`
                  : `${PLAN_MEDIA_HINT} • H.264 MP4 • 24–30 FPS • 60–90 sec • ~3–4 Mbps (15–30 MB) • Max 50MB`}
              </p>

              <div style={{ marginBottom: '12px' }}>
                <input
                  ref={inputRef}
                  type="text"
                  value={urlInput}
                  onChange={handleUrlChange}
                  onPaste={handlePaste}
                  placeholder={mediaType === 'gif' ? 'Paste GIF URL here...' : 'Paste video URL here...'}
                  style={{
                    width: '100%',
                    padding: '12px 16px',
                    fontSize: '14px',
                    border: '2px solid #e2e8f0',
                    borderRadius: '10px',
                    outline: 'none',
                    boxSizing: 'border-box',
                    transition: 'border-color 0.2s'
                  }}
                  onFocus={(e) => e.target.style.borderColor = '#6366f1'}
                  onBlur={handleBlur}
                />
              </div>

              {/* Preview Section */}
              {(previewUrl || isValidating) && (
                <div style={{
                  marginBottom: '12px',
                  padding: '12px',
                  backgroundColor: '#fff',
                  borderRadius: '10px',
                  border: '1px solid #e2e8f0'
                }}>
                  {isValidating ? (
                    <div style={{ textAlign: 'center', padding: '20px', color: '#64748b' }}>
                      <span style={{ animation: 'pulse 1s infinite' }}>Validating image...</span>
                    </div>
                  ) : mediaType === 'image' || mediaType === 'gif' ? (
                    <MediaFrame style={{ borderRadius: '8px' }}>
                      <img src={previewUrl} alt="Preview" style={planMediaFit} />
                    </MediaFrame>
                  ) : (
                    <div style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '12px',
                      padding: '8px'
                    }}>
                      <div style={{
                        width: '48px',
                        height: '48px',
                        borderRadius: '8px',
                        background: 'linear-gradient(135deg, #7c3aed, #5b21b6)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center'
                      }}>
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="#fff">
                          <polygon points="5,3 19,12 5,21" />
                        </svg>
                      </div>
                      <div>
                        <p style={{ fontSize: '13px', fontWeight: '600', color: '#0f172a', margin: '0 0 2px 0' }}>Video URL detected</p>
                        <p style={{ fontSize: '11px', color: '#64748b', margin: 0, wordBreak: 'break-all' }}>{previewUrl.slice(0, 50)}...</p>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Error Message */}
              {error && (
                <p style={{ 
                  fontSize: '12px', 
                  color: '#ef4444', 
                  margin: '0 0 12px 0',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px'
                }}>
                  <span>⚠️</span> {error}
                </p>
              )}

              {/* Type Selector + Add Button */}
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                {allowVideo && (
                  <select
                    value={mediaType}
                    onChange={(e) => setMediaType(e.target.value)}
                    style={{
                      padding: '10px 14px',
                      fontSize: '13px',
                      fontWeight: '500',
                      border: '2px solid #e2e8f0',
                      borderRadius: '8px',
                      backgroundColor: '#fff',
                      cursor: 'pointer'
                    }}
                  >
                    <option value="image">🖼️ Image</option>
                    <option value="video">🎬 Video</option>
                    <option value="gif">🎞️ GIF</option>
                  </select>
                )}
                
                <button
                  type="button"
                  onClick={handleAdd}
                  disabled={!urlInput || isValidating}
                  style={{
                    flex: 1,
                    padding: '10px 16px',
                    fontSize: '13px',
                    fontWeight: '600',
                    color: (!urlInput || isValidating) ? '#94a3b8' : '#fff',
                    background: (!urlInput || isValidating) 
                      ? '#e2e8f0' 
                      : 'linear-gradient(135deg, #6366f1, #4f46e5)',
                    border: 'none',
                    borderRadius: '8px',
                    cursor: (!urlInput || isValidating) ? 'not-allowed' : 'pointer',
                    transition: 'all 0.2s'
                  }}
                >
                  + Add {mediaType === 'gif' ? 'GIF' : 'Video'}
                </button>
              </div>

              {/* Helper text */}
              <p style={{ 
                fontSize: '11px', 
                color: '#94a3b8', 
                margin: '10px 0 0 0',
                textAlign: 'center'
              }}>
                {media.length}/{maxItems} items • {mediaType === 'gif' ? 'Animated GIF autoplays and loops in the client Plans marketplace' : 'Supports YouTube, Vimeo, MP4, animated GIF'}
              </p>
            </>
          )}

          {/* Mode switcher: image upload / video URL / animated GIF */}
          {allowVideo && (
            <div style={{ marginTop: '12px', textAlign: 'center', display: 'flex', gap: '14px', justifyContent: 'center', flexWrap: 'wrap' }}>
              {mediaType !== 'image' && (
                <button
                  type="button"
                  onClick={() => switchMediaType('image')}
                  style={modeLinkStyle}
                >
                  or upload image instead
                </button>
              )}
              {mediaType !== 'video' && (
                <button
                  type="button"
                  onClick={() => switchMediaType('video')}
                  style={modeLinkStyle}
                >
                  or add video URL instead
                </button>
              )}
              {mediaType !== 'gif' && (
                <button
                  type="button"
                  onClick={() => switchMediaType('gif')}
                  style={modeLinkStyle}
                >
                  or upload GIF instead
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Max items reached message */}
      {media.length >= maxItems && (
        <p style={{ 
          fontSize: '12px', 
          color: '#64748b', 
          textAlign: 'center',
          margin: '8px 0 0 0'
        }}>
          Maximum {maxItems} items reached. Remove an item to add more.
        </p>
      )}
    </div>
  );
};

export default MediaUploader;
