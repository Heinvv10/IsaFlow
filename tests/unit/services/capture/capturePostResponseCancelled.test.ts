/** Migration 1074: the capture reply tells the reader the scan matched a cancelled bill, and says nothing otherwise. */
import { describe, it, expect } from 'vitest';
import { capturePostBody, type CapturePostBodyInput } from '@/modules/accounting/services/capture/capturePostResponse';

const WARNING = 'This document matches bill INV-1, which was cancelled. It is saved as a draft for you to check.';
const input = (decision: CapturePostBodyInput['decision']): CapturePostBodyInput => ({
  invoice: { id: 'i', invoice_number: 'INV-1' }, status: 'draft', supplierMatch: { supplierName: 'Acme', confidence: 1 },
  pipelineConfidence: 1, approvalRoute: 'manual_review', warnings: ['check the date'], decision, approveWithheld: false,
  followUps: { threeWayMatch: null, provisionalAttach: {} } as never, approvalRequired: false, approvalRequest: null,
});

describe('capturePostBody and a cancelled match', () => {
  it('carries the warning beside the others', () => {
    const body = capturePostBody(input({ outcome: 'route_review', reasons: [WARNING], rule: null, cancelledWarning: WARNING }));
    expect(body.cancelledMatch).toBe(WARNING);
    expect(body.warnings).toEqual(['check the date', WARNING]);
  });

  it('adds nothing without one', () => {
    const body = capturePostBody(input({ outcome: 'route_review', reasons: ['no rule'], rule: null }));
    expect(body).not.toHaveProperty('cancelledMatch');
    expect(body.warnings).toEqual(['check the date']);
  });
});
