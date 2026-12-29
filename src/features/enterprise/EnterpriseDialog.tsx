/** EnterpriseDialog — create an enterprise, become its owner, and select it. */
import {
  Alert,
  Button,
  ButtonGroup,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  Text,
} from '@mieweb/ui';
import { AppModal, EMPTY_SUBMIT } from '@ui/AppModal';
import React, { useState } from 'react';

import { ApiError, enterpriseApi } from '../../lib/api';
import { useTeam } from '../../lib/TeamContext';
import { ENTERPRISE_STRINGS } from './enterpriseStrings';
import { NameAndSlugFields, useNameAndSlug } from './NameAndSlug';

const S = ENTERPRISE_STRINGS.enterpriseDialog;
const ACTIONS = ENTERPRISE_STRINGS.orgDialog;

export const EnterpriseDialog: React.FC<{
  onClose: () => void;
  /** Called instead of `onClose` once the enterprise exists. */
  onCreated?: () => void;
}> = ({ onClose, onCreated = onClose }) => {
  const { refetchEnterprises, setSelectedEnterpriseId } = useTeam();
  const field = useNameAndSlug({ isAvailable: enterpriseApi.checkSlugAvailability });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const create = async () => {
    if (saving || field.incomplete) return;
    setSaving(true);
    setError(null);
    try {
      const created = await enterpriseApi.create({
        name: field.name.trim(),
        slug: field.slug.trim() || undefined,
      });
      // Select it once it is in the list, or TeamContext resets an unknown id.
      await refetchEnterprises();
      setSelectedEnterpriseId(created.id);
      onCreated();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : S.createFailed);
    } finally {
      setSaving(false);
    }
  };

  return (
    <AppModal open onOpenChange={(open) => !open && !saving && onClose()}>
      <ModalHeader>
        <ModalTitle>{S.title}</ModalTitle>
      </ModalHeader>
      <ModalBody className="space-y-4">
        <Text variant="muted" size="sm">
          {S.description}
        </Text>
        {error && <Alert variant="danger">{error}</Alert>}
        <NameAndSlugFields
          field={field}
          namePlaceholder={S.namePlaceholder}
          slugPlaceholder={S.slugPlaceholder}
          disabled={saving}
        />
      </ModalBody>
      <ModalFooter>
        <ButtonGroup>
          <Button variant="outline" onClick={onClose} disabled={saving}>
            {ACTIONS.cancel}
          </Button>
          <Button
            onClick={() => void create()}
            disabled={saving}
            aria-disabled={field.incomplete}
            className={EMPTY_SUBMIT}
          >
            {saving ? ACTIONS.creating : ACTIONS.create}
          </Button>
        </ButtonGroup>
      </ModalFooter>
    </AppModal>
  );
};
