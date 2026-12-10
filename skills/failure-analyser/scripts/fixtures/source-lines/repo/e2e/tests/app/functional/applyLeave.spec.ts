import { expect, test } from '../../../fixtures/pages';

test.describe('functional apply leave', () => {
    test('should list only eligible leave types', async ({
        applyLeavePage,
        leaveType,
        ineligibleType,
    }) => {
        await test.step('GIVEN the employee opens Apply Leave', async () => {
            await applyLeavePage.open();
        });

        await test.step('WHEN they open the Leave Type options', async () => {
            await applyLeavePage.openLeaveTypeOptions();
        });

        await test.step('THEN only the type they hold days of is listed', async () => {
            await expect(
                applyLeavePage.leaveTypeOption(leaveType.name)
            ).toBeVisible();
            await expect(
                applyLeavePage.leaveTypeOption(ineligibleType.name)
            ).toHaveCount(0);
        });
    });

    test('should warn when a request overlaps', async ({
        applyLeavePage,
        leaveType,
    }) => {
        await test.step('WHEN they request a date already taken', async () => {
            await applyLeavePage.open();
            await applyLeavePage.submitLeave(leaveType.name);
        });

        await test.step('THEN a warning says the submission failed', async () => {
            await expect(applyLeavePage.submitFailedMessage).toBeVisible();
        });
    });
});
