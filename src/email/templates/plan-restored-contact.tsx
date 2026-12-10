import { Text } from '@react-email/components';
import * as React from 'react';
import { BaseEmail, paragraph } from './base';

interface PlanRestoredContactEmailProps {
  contactFirstName: string;
  /**
   * The plan owner's full name. Omit when their account has none: the email
   * then says "the plan's owner".
   */
  ownerName?: string;
  /**
   * How the contact's access was set up:
   * - 'immediate': the plan is back in their shared plans
   * - 'upon_passing': they are again named to get access later
   */
  accessTiming: 'immediate' | 'upon_passing';
  /**
   * Dependent plans only: first name of the person the plan is about.
   * Omit for a self plan. Never the owner's private called name.
   */
  subjectFirstName?: string;
}

export const PlanRestoredContactEmail = ({
  contactFirstName,
  ownerName,
  accessTiming,
  subjectFirstName,
}: PlanRestoredContactEmailProps) => {
  const restoredPlan = subjectFirstName
    ? `the Legacy Made plan they manage for ${subjectFirstName}`
    : 'their Legacy Made plan';

  return (
    <BaseEmail
      preview={
        ownerName
          ? `${ownerName} restored a Legacy Made plan you're a trusted contact for`
          : "A Legacy Made plan you're a trusted contact for was restored"
      }
      heading="A plan you're a trusted contact for is back"
    >
      <Text style={paragraph}>Hi {contactFirstName},</Text>
      <Text style={paragraph}>
        {ownerName ?? "The plan's owner"} has restored {restoredPlan}.
      </Text>
      {accessTiming === 'immediate' ? (
        <Text style={paragraph}>
          The plan is back in Legacy Made for you, and your access is the same
          as before.
        </Text>
      ) : (
        <Text style={paragraph}>
          You are a trusted contact for this plan again, the same as before.
        </Text>
      )}
      <Text style={paragraph}>There is nothing you need to do.</Text>
    </BaseEmail>
  );
};

PlanRestoredContactEmail.PreviewProps = {
  contactFirstName: 'Sarah',
  ownerName: 'Michael Thompson',
  accessTiming: 'immediate',
  subjectFirstName: 'Linda',
} satisfies PlanRestoredContactEmailProps;

export default PlanRestoredContactEmail;
