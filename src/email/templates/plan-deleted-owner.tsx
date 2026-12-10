import { Link, Text } from '@react-email/components';
import * as React from 'react';
import { BaseEmail, linkStyle, paragraph, secondaryText } from './base';

interface PlanDeletedOwnerEmailProps {
  firstName: string;
  /** When the plan stops being restorable and is removed for good. */
  restoreUntil: Date;
  /** IANA time zone to print `restoreUntil` in (the owner's, else 'UTC'). */
  timeZone: string;
  supportEmail: string;
  /**
   * Dependent plans only: what the owner calls the person the plan is about
   * ("Mom"). Omit for a self plan.
   */
  planSubjectName?: string;
}

/**
 * Prints a moment as "January 8, 2027 at 2:30 PM MST".
 *
 * @param moment the moment to print
 * @param timeZone IANA time zone name; an unknown one falls back to UTC
 * @returns the date, time and short time zone name in US English
 */
export function formatRestoreDeadline(moment: Date, timeZone: string): string {
  const print = (zone: string) =>
    `${moment.toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      timeZone: zone,
    })} at ${moment.toLocaleTimeString('en-US', {
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
      timeZone: zone,
    })}`;

  try {
    return print(timeZone);
  } catch {
    // The stored time zone comes from the device and isn't validated here.
    return print('UTC');
  }
}

export const PlanDeletedOwnerEmail = ({
  firstName,
  restoreUntil,
  timeZone,
  supportEmail,
  planSubjectName,
}: PlanDeletedOwnerEmailProps) => {
  const deletedPlan = planSubjectName
    ? `${planSubjectName}'s plan`
    : 'Your own plan';
  const deadline = formatRestoreDeadline(restoreUntil, timeZone);

  return (
    <BaseEmail
      preview={`You can restore it until ${deadline}`}
      heading="A plan was deleted"
    >
      <Text style={paragraph}>Hi {firstName},</Text>
      <Text style={paragraph}>
        {deletedPlan} was deleted from your Legacy Made account.
      </Text>
      <Text style={paragraph}>
        Nothing has been removed yet. You can restore the plan, with everything
        in it, from the Legacy Made app until {deadline}. After that, the plan
        and everything in it will be removed for good.
      </Text>
      <Text style={paragraph}>
        While the plan is deleted, the people you shared it with can't open it.
        If you restore it, their access comes back as it was.
      </Text>
      <Text style={secondaryText}>
        If you didn't delete this plan, restore it in the app and contact
        support at{' '}
        <Link href={`mailto:${supportEmail}`} style={linkStyle}>
          {supportEmail}
        </Link>
        .
      </Text>
    </BaseEmail>
  );
};

PlanDeletedOwnerEmail.PreviewProps = {
  firstName: 'Michael',
  restoreUntil: new Date('2027-01-08T21:30:00Z'),
  timeZone: 'America/Denver',
  supportEmail: 'support@mylegacymade.com',
  planSubjectName: 'Mom',
} satisfies PlanDeletedOwnerEmailProps;

export default PlanDeletedOwnerEmail;
