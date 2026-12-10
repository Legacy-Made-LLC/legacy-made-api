import { Text } from '@react-email/components';
import * as React from 'react';
import { BaseEmail, paragraph } from './base';

interface PlanDeletedContactEmailProps {
  contactFirstName: string;
  /**
   * The plan owner's full name. Omit when their account has none: the email
   * then says "the plan's owner".
   */
  ownerName?: string;
  /**
   * How the contact's access was set up:
   * - 'immediate': the plan was in their shared plans
   * - 'upon_passing': they were named to get access later, and could not
   *   open the plan yet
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
  // How to name the owner at the start of a sentence, and inside one.
  const ownerAtSentenceStart = ownerName ?? "The plan's owner";
  const ownerMidSentence = ownerName ?? "the plan's owner";

  return (
    <BaseEmail
      preview={
        ownerName
          ? `${ownerName} removed a Legacy Made plan you're a trusted contact for`
          : "A Legacy Made plan you're a trusted contact for was removed"
      }
      heading="A plan you're a trusted contact for was removed"
    >
      <Text style={paragraph}>Hi {contactFirstName},</Text>
      <Text style={paragraph}>
        {ownerAtSentenceStart} has removed {removedPlan}.
      </Text>
      {accessTiming === 'immediate' ? (
        <Text style={paragraph}>
          The whole plan was removed, so it no longer appears in Legacy Made for
          you. If {ownerMidSentence} restores it, your access will return as it
          was.
        </Text>
      ) : (
        <Text style={paragraph}>
          The whole plan was removed, so your role as a trusted contact for it
          has ended for now. If {ownerMidSentence} restores the plan, your role
          will return as it was.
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
