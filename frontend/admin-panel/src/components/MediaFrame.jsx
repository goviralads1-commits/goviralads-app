import React from 'react';

/**
 * MediaFrame — the single media presentation standard for GoViralAds plans.
 *
 * Used by Admin plan create/edit previews and mirrored in the client app's Plan
 * List and Plan View, so the admin preview always matches what clients see.
 *
 * Standard: 16:9 (the YouTube thumbnail ratio).
 * - Recommended resolution: 1920 x 1080. Smaller 16:9 media such as 1280 x 720
 *   is accepted.
 * - Media is never cropped, stretched or distorted. Images and GIFs use
 *   `object-fit: contain` (GIFs stay <img>, so their animation is preserved)
 *   and direct videos keep their intrinsic frame inside the same box.
 * - Embeds (YouTube/Vimeo) are natively 16:9 and simply fill the frame.
 * - Unused space stays a neutral colour.
 *
 * This component only controls the presentation box: uploads, storage URLs,
 * gallery order, poster handling and playback attributes are untouched.
 */
export const PLAN_MEDIA_RATIO_LABEL = '16:9';
export const PLAN_MEDIA_RECOMMENDED = '1920 × 1080';
export const PLAN_MEDIA_MINIMUM = '1280 × 720';
export const PLAN_MEDIA_BACKGROUND = '#f1f5f9';
export const PLAN_MEDIA_HINT =
  `Recommended ${PLAN_MEDIA_RECOMMENDED} (${PLAN_MEDIA_RATIO_LABEL}). Smaller 16:9 media such as ${PLAN_MEDIA_MINIMUM} is accepted.`;

// Shared fit for <img> and <video>: complete frame, letterboxed on the neutral
// background instead of cropped.
export const planMediaFit = {
  width: '100%',
  height: '100%',
  objectFit: 'contain',
  display: 'block'
};

const MediaFrame = ({
  children,
  ratio = '16 / 9',
  background = PLAN_MEDIA_BACKGROUND,
  style,
  className,
  ...rest
}) => (
  <div
    className={className}
    style={{
      position: 'relative',
      width: '100%',
      aspectRatio: ratio,
      backgroundColor: background,
      overflow: 'hidden',
      ...style
    }}
    {...rest}
  >
    {children}
  </div>
);

export default MediaFrame;
