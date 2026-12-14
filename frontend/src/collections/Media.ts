// Copyright (C) 2025 Intel Corporation
// SPDX-License-Identifier: Apache-2.0

import type { CollectionConfig } from 'payload'

export const Media: CollectionConfig = {
  slug: 'media',
  upload: {
    staticDir: 'data/media',
    // T9 mitigation: only the image formats the embedding pipeline actually produces.
    mimeTypes: [
      'image/jpeg',
      'image/png',
      'image/webp',
      'image/gif',
      'image/tiff',
      'image/svg+xml',
      'image/avif',
      'image/bmp',
      'image/heif',
    ],
  },
  access: {
    // Media is created only by the upload handler (local API bypasses access control).
    create: () => false,
    read: () => true,
    delete: () => true,
    update: () => true,
  },
  fields: [
    {
      name: 'source',
      type: 'relationship',
      relationTo: 'sources',
      required: true,
    },
    {
      name: 'filename',
      type: 'text',
      required: true,
    },
    {
      name: 'metadata',
      type: 'json',
      required: true,
    },
    {
      name: 'order',
      type: 'number',
      required: true,
    },
  ],
}
