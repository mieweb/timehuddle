/**
 * The name and slug pair of the enterprise and organization dialogs: the slug
 * follows the name until it is edited, and is checked for availability as you type.
 */
import { Input, Text } from '@mieweb/ui';
import React, { useEffect, useRef, useState } from 'react';

import { ENTERPRISE_STRINGS } from './enterpriseStrings';

const S = ENTERPRISE_STRINGS.orgDialog;

type SlugStatus = 'idle' | 'checking' | 'available' | 'taken';

function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 64);
}

interface NameAndSlugOptions {
  /** What is being edited; none when creating. */
  initial?: { name: string; slug: string };
  isAvailable: (slug: string) => Promise<boolean>;
}

export function useNameAndSlug({ initial, isAvailable }: NameAndSlugOptions) {
  const [name, setName] = useState(initial?.name ?? '');
  const [slug, setSlug] = useState(initial?.slug ?? '');
  const [slugEdited, setSlugEdited] = useState(Boolean(initial));
  const [slugStatus, setSlugStatus] = useState<SlugStatus>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Every edit advances this, so an answer for an older slug is ignored.
  const slugSeq = useRef(0);

  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);

  const checkSlug = (next: string) => {
    const seq = ++slugSeq.current;
    if (timer.current) clearTimeout(timer.current);
    // The server saves the slugified value, so that is the one to check.
    const candidate = slugify(next);
    if (!candidate || candidate === initial?.slug) return setSlugStatus('idle');
    setSlugStatus('checking');
    timer.current = setTimeout(() => {
      const settle = (status: SlugStatus) => seq === slugSeq.current && setSlugStatus(status);
      // A failed check says nothing; saving still refuses a taken slug.
      isAvailable(candidate).then(
        (available) => settle(available ? 'available' : 'taken'),
        () => settle('idle'),
      );
    }, 400);
  };

  const changeName = (next: string) => {
    setName(next);
    if (slugEdited) return;
    const derived = slugify(next);
    setSlug(derived);
    checkSlug(derived);
  };

  const changeSlug = (next: string) => {
    setSlug(next);
    setSlugEdited(true);
    checkSlug(next);
  };

  const incomplete = !name.trim() || slugStatus === 'taken';
  return { name, slug, slugStatus, changeName, changeSlug, incomplete };
}

const STATUS_VARIANT = { checking: 'muted', available: 'success', taken: 'destructive' } as const;

interface NameAndSlugFieldsProps {
  field: ReturnType<typeof useNameAndSlug>;
  namePlaceholder: string;
  slugPlaceholder: string;
  disabled: boolean;
}

export const NameAndSlugFields: React.FC<NameAndSlugFieldsProps> = ({
  field,
  namePlaceholder,
  slugPlaceholder,
  disabled,
}) => (
  <>
    <Input
      label={S.name}
      value={field.name}
      onChange={(e) => field.changeName(e.target.value)}
      placeholder={namePlaceholder}
      disabled={disabled}
    />
    <div className="slug-field">
      <Input
        label={S.slug}
        value={field.slug}
        onChange={(e) => field.changeSlug(e.target.value)}
        placeholder={slugPlaceholder}
        disabled={disabled}
      />
      {field.slugStatus !== 'idle' && (
        <Text size="xs" role="status" variant={STATUS_VARIANT[field.slugStatus]} className="mt-1">
          {S[field.slugStatus]}
        </Text>
      )}
    </div>
  </>
);
