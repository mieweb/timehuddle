import { Button, ButtonGroup } from '@mieweb/ui';
import React from 'react';

import { text } from './strings';

/** A dialog's Cancel and confirm, side by side in one ButtonGroup. */
export const ButtonPair: React.FC<{
  onCancel: () => void;
  onConfirm: () => void;
  confirm: string;
  cancel?: string;
  danger?: boolean;
}> = ({ onCancel, onConfirm, confirm, cancel = text.cancel, danger }) => (
  <ButtonGroup role="group" className="dialog-actions">
    <Button variant={danger ? 'danger' : 'outline'} onClick={onCancel}>
      {cancel}
    </Button>
    <Button variant="primary" onClick={onConfirm}>
      {confirm}
    </Button>
  </ButtonGroup>
);
