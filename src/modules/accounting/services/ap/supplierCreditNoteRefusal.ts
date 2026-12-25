/** Before any write; each message is for the person raising or posting the note. */
export class SupplierCreditNoteRefusal extends Error {
  readonly code = 'SUPPLIER_CREDIT_NOTE_BILL_REFUSED';
  constructor(message: string) {
    super(message);
    this.name = 'SupplierCreditNoteRefusal';
  }
}
