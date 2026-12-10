import type { Locator, Page } from '@playwright/test';

export class ApplyLeavePage {
    readonly submitFailedMessage: Locator;

    constructor(private readonly page: Page) {
        this.submitFailedMessage = page
            .locator('.oxd-toast')
            .getByText('Failed to Submit');
    }

    async open(): Promise<void> {
        await this.page.goto('/web/index.php/leave/applyLeave');
    }

    async openLeaveTypeOptions(): Promise<void> {
        await this.page.getByText('-- Select --').click();
    }

    leaveTypeOption(name: string): Locator {
        return this.page.getByRole('option', { name, exact: true });
    }

    async submitLeave(leaveType: string): Promise<void> {
        await this.openLeaveTypeOptions();
        await this.leaveTypeOption(leaveType).click();
        await this.page.getByRole('button', { name: 'Apply' }).click();
    }
}
