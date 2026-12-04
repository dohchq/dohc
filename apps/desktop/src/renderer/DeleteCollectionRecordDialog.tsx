import { Trash2 } from "lucide-react";
import { ConfirmDialog } from "./ui/ConfirmDialog";

export function DeleteCollectionRecordDialog(props: {
  collectionName: string;
  recordId: string | number;
  recordLabel?: string;
  onCancel(): void;
  onConfirm(): void;
}) {
  return (
    <ConfirmDialog
      intent="danger"
      icon={Trash2}
      title={`Delete ${props.recordLabel ?? `record ${props.recordId}`} from ${props.collectionName}?`}
      confirmLabel="Delete record"
      testId="delete-collection-record"
      cancelTestId="delete-collection-record-cancel"
      confirmTestId="delete-collection-record-confirm"
      onCancel={props.onCancel}
      onConfirm={props.onConfirm}
    >
      <p>This cannot be undone.</p>
    </ConfirmDialog>
  );
}
