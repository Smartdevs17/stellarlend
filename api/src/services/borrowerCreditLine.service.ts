import { Logger } from '../utils/logger';

export interface CreditLineConfig {
  borrowerId: string;
  maxCreditLimit: string;
  currentUtilization: string;
  interestRate: number;
  selfServeEnabled: boolean;
  autoApprovalThreshold: string;
  createdAt: number;
  updatedAt: number;
}

export interface CreditLineRequest {
  borrowerId: string;
  requestedAmount: string;
  purpose: string;
  timestamp: number;
}

export interface CreditLineApproval {
  requestId: string;
  borrowerId: string;
  approvedAmount: string;
  autoApproved: boolean;
  approvedAt: number;
}

export class BorrowerCreditLineService {
  private creditLines: Map<string, CreditLineConfig> = new Map();
  private pendingRequests: Map<string, CreditLineRequest> = new Map();

  constructor(private readonly logger: Logger) {}

  public createCreditLine(config: Omit<CreditLineConfig, 'createdAt' | 'updatedAt'>): void {
    const now = Date.now();
    const creditLine: CreditLineConfig = {
      ...config,
      createdAt: now,
      updatedAt: now,
    };

    this.creditLines.set(config.borrowerId, creditLine);
    this.logger.info('Credit line created', {
      borrowerId: config.borrowerId,
      maxCreditLimit: config.maxCreditLimit,
      selfServeEnabled: config.selfServeEnabled,
    });
  }

  public getCreditLine(borrowerId: string): CreditLineConfig | undefined {
    return this.creditLines.get(borrowerId);
  }

  public updateCreditLine(
    borrowerId: string,
    updates: Partial<Omit<CreditLineConfig, 'borrowerId' | 'createdAt' | 'updatedAt'>>,
  ): boolean {
    const existing = this.creditLines.get(borrowerId);
    if (!existing) {
      this.logger.warn('Cannot update non-existent credit line', { borrowerId });
      return false;
    }

    const updated: CreditLineConfig = {
      ...existing,
      ...updates,
      updatedAt: Date.now(),
    };

    this.creditLines.set(borrowerId, updated);
    this.logger.info('Credit line updated', { borrowerId, updates });
    return true;
  }

  public async requestCredit(request: CreditLineRequest): Promise<CreditLineApproval | null> {
    const creditLine = this.creditLines.get(request.borrowerId);

    if (!creditLine) {
      this.logger.warn('Credit line does not exist for borrower', {
        borrowerId: request.borrowerId,
      });
      return null;
    }

    if (!creditLine.selfServeEnabled) {
      this.logger.info('Self-serve not enabled; queuing for manual approval', {
        borrowerId: request.borrowerId,
        requestedAmount: request.requestedAmount,
      });

      const requestId = `req_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
      this.pendingRequests.set(requestId, request);
      return null;
    }

    const availableCredit = this.calculateAvailableCredit(creditLine);
    const requestedAmount = BigInt(request.requestedAmount);
    const autoApprovalThreshold = BigInt(creditLine.autoApprovalThreshold);

    if (requestedAmount > availableCredit) {
      this.logger.warn('Requested amount exceeds available credit', {
        borrowerId: request.borrowerId,
        requestedAmount: request.requestedAmount,
        availableCredit: availableCredit.toString(),
      });
      return null;
    }

    const autoApproved = requestedAmount <= autoApprovalThreshold;

    if (!autoApproved) {
      this.logger.info('Amount exceeds auto-approval threshold; queuing', {
        borrowerId: request.borrowerId,
        requestedAmount: request.requestedAmount,
        autoApprovalThreshold: creditLine.autoApprovalThreshold,
      });

      const requestId = `req_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
      this.pendingRequests.set(requestId, request);
      return null;
    }

    const newUtilization = BigInt(creditLine.currentUtilization) + requestedAmount;
    this.updateCreditLine(request.borrowerId, {
      currentUtilization: newUtilization.toString(),
    });

    const approval: CreditLineApproval = {
      requestId: `req_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      borrowerId: request.borrowerId,
      approvedAmount: request.requestedAmount,
      autoApproved: true,
      approvedAt: Date.now(),
    };

    this.logger.info('Credit request auto-approved', {
      borrowerId: request.borrowerId,
      approvedAmount: request.requestedAmount,
    });

    return approval;
  }

  public async manualApproval(requestId: string, approvedAmount: string): Promise<CreditLineApproval | null> {
    const request = this.pendingRequests.get(requestId);
    if (!request) {
      this.logger.warn('Request not found for manual approval', { requestId });
      return null;
    }

    const creditLine = this.creditLines.get(request.borrowerId);
    if (!creditLine) {
      this.logger.warn('Credit line not found for borrower', {
        borrowerId: request.borrowerId,
      });
      return null;
    }

    const availableCredit = this.calculateAvailableCredit(creditLine);
    const approvedAmountBigInt = BigInt(approvedAmount);

    if (approvedAmountBigInt > availableCredit) {
      this.logger.warn('Manual approval exceeds available credit', {
        borrowerId: request.borrowerId,
        approvedAmount,
        availableCredit: availableCredit.toString(),
      });
      return null;
    }

    const newUtilization = BigInt(creditLine.currentUtilization) + approvedAmountBigInt;
    this.updateCreditLine(request.borrowerId, {
      currentUtilization: newUtilization.toString(),
    });

    this.pendingRequests.delete(requestId);

    const approval: CreditLineApproval = {
      requestId,
      borrowerId: request.borrowerId,
      approvedAmount,
      autoApproved: false,
      approvedAt: Date.now(),
    };

    this.logger.info('Credit request manually approved', {
      requestId,
      borrowerId: request.borrowerId,
      approvedAmount,
    });

    return approval;
  }

  public repayCredit(borrowerId: string, amount: string): boolean {
    const creditLine = this.creditLines.get(borrowerId);
    if (!creditLine) {
      this.logger.warn('Credit line not found for repayment', { borrowerId });
      return false;
    }

    const currentUtilization = BigInt(creditLine.currentUtilization);
    const repaymentAmount = BigInt(amount);

    if (repaymentAmount > currentUtilization) {
      this.logger.warn('Repayment exceeds current utilization', {
        borrowerId,
        amount,
        currentUtilization: currentUtilization.toString(),
      });
      return false;
    }

    const newUtilization = currentUtilization - repaymentAmount;
    this.updateCreditLine(borrowerId, {
      currentUtilization: newUtilization.toString(),
    });

    this.logger.info('Credit repaid', {
      borrowerId,
      amount,
      newUtilization: newUtilization.toString(),
    });

    return true;
  }

  private calculateAvailableCredit(creditLine: CreditLineConfig): bigint {
    const maxLimit = BigInt(creditLine.maxCreditLimit);
    const utilization = BigInt(creditLine.currentUtilization);
    return maxLimit - utilization;
  }

  public getStats() {
    const stats = {
      totalCreditLines: this.creditLines.size,
      pendingRequests: this.pendingRequests.size,
      creditLines: Array.from(this.creditLines.values()).map((cl) => ({
        borrowerId: cl.borrowerId,
        maxCreditLimit: cl.maxCreditLimit,
        currentUtilization: cl.currentUtilization,
        availableCredit: this.calculateAvailableCredit(cl).toString(),
        selfServeEnabled: cl.selfServeEnabled,
      })),
    };

    return stats;
  }
}
