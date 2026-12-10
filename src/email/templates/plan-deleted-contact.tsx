import { Text } from '@react-email/components';
import * as React from 'react';
import { BaseEmail, paragraph } from './base';

interface PlanDeletedContactEmailProps {
  contactFirstName: string;
  /** The plan owner's full name, or a stand-in when they have none. */
  ownerName: string;
  /**
   * How the contact's access was set up:
   * - 'immediate': the plan was in their shared plans
   * - 'upon_passing': they were named to get access later
   */
  accessTiming: 'immediate' | 'upon_passing';
  /**
   * Dependent plans only: first name of the person the plan is about.
   * Omit for a self plan. Never the owner's private called name.
   */
  subjectFirstName?: string;
}

export const PlanDeletedContactEmail = ({
  contactFirstName,
  ownerName,
  accessTiming,
  subjectFirstName,
}: PlanDeletedContactEmailProps) => {
  const removedPlan = subjectFirstName
    ? `the Legacy Made plan they manage for ${subjectFirstName}`
    : 'their Legacy Made plan';

  return (
    <BaseEmail
      preview={`${ownerName} removed a Legacy Made plan they shared with you`}
      heading="A plan shared with you was removed"
    >
      <Text style={paragraph}>Hi {contactFirstName},</Text>
      <Text style={paragraph}>
        {ownerName} has removed {removedPlan}.
      </Text>
      {accessTiming === 'immediate' ? (
        <Text style={paragraph}>
          The plan no longer appears in Legacy Made for you. If {ownerName}{' '}
          restores it, your access will return as it was.
        </Text>
      ) : (
        <Text style={paragraph}>
          You are no longer set up as a trusted contact for this plan. If{' '}
          {ownerName} restores it, your role will return as it was.
        </Text>
      )}
      <Text style={paragraph}>There is nothing you need to do.</Text>
    </BaseEmail>
  );
};

PlanDeletedContactEmail.PreviewProps = {
  contactFirstName: 'Sarah',
  ownerName: 'Michael Thompson',
  accessTiming: 'immediate',
  subjectFirstName: 'Linda',
} satisfies PlanDeletedContactEmailProps;

export default PlanDeletedContactEmail;
