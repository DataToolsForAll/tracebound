import React from 'react';
import {
  Modal, ModalHeader, ModalTitle, ModalBody, ModalFooter, Stack, Text, Button,
} from '@forge/react';
import { removeSampleText } from '../lib/view.js';

/**
 * Confirmation before "Remove sample data" deletes the run's issues. Cancel is the first button,
 * and closing the dialog (Escape, the overlay) cancels too; nothing is deleted until the danger
 * button is clicked. The parent wraps this in a ModalTransition.
 */
export const RemoveSampleModal = ({ projectKey, run, onConfirm, onCancel }) => {
  const t = removeSampleText({ projectKey, run });
  return (
    <Modal onClose={onCancel}>
      <ModalHeader>
        <ModalTitle>{t.title}</ModalTitle>
      </ModalHeader>
      <ModalBody>
        <Stack space="space.100">
          <Text>{t.deletes}</Text>
          <Text>{t.keeps}</Text>
        </Stack>
      </ModalBody>
      <ModalFooter>
        <Button appearance="subtle" onClick={onCancel}>{t.cancel}</Button>
        <Button appearance="danger" onClick={onConfirm}>{t.confirm}</Button>
      </ModalFooter>
    </Modal>
  );
};
