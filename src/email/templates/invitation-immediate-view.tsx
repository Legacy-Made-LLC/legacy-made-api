import { Button, Link, Text } from '@react-email/components';
import * as React from 'react';
import { describeInvitedAccess } from '../../lib/access-level-labels';
import { AccessLevel } from '../../lib/types/cls';
import { DependentPlanSubject } from '../../plans/plan-display';
import {
  BaseEmail,
  buttonPrimary,
  linkStyle,
  paragraph,
  secondaryText,
} from './base';

interface InvitationImmediateViewEmailProps {
  contactFirstName: string;
  ownerName: string;
  accessLevel: Exclude<AccessLevel, 'full_edit'>;
  invitationUrl: string;
  /**
   * Dependent plans only: the person the owner manages the plan for.
   * Omit for a self plan.
   */
  dependentSubject?: DependentPlanSubject;
}

export const InvitationImmediateViewEmail = ({
  contactFirstName,
  ownerName,
  accessLevel,
  invitationUrl,
  dependentSubject,
}: InvitationImmediateViewEmailProps) => {
  const accessDescription = describeInvitedAccess(
    accessLevel,
    dependentSubject?.firstName,
  );

  return (
    <BaseEmail
      preview={
        dependentSubject
          ? `${ownerName} has shared ${dependentSubject.fullName}'s Legacy Made plan with you`
          : `${ownerName} has shared their Legacy Made plan with you`
      }
      heading={
        dependentSubject
          ? `${ownerName} has shared ${dependentSubject.fullName}'s plan with you`
          : `${ownerName} has shared their plan with you`
      }
    >
      <Text style={paragraph}>Hi {contactFirstName},</Text>
      {dependentSubject ? (
        <Text style={paragraph}>
          {ownerName} manages a Legacy Made plan for{' '}
          {dependentSubject.firstName} and has invited you to{' '}
          {accessDescription}. This is a way of keeping you connected to what
          matters most to {dependentSubject.firstName}.
        </Text>
      ) : (
        <Text style={paragraph}>
          {ownerName} has invited you to {accessDescription}. This is their way
          of keeping you connected to what matters most to them.
        </Text>
      )}
      <Text style={paragraph}>
        Whenever you're ready, click below to view the invitation.
      </Text>
      <Button style={buttonPrimary} href={invitationUrl}>
        View Invitation
      </Button>
      <Text style={secondaryText}>
        Or copy and paste this URL into your browser:{' '}
        <Link href={invitationUrl} style={linkStyle}>
          {invitationUrl}
        </Link>
      </Text>
    </BaseEmail>
  );
};

InvitationImmediateViewEmail.PreviewProps = {
  contactFirstName: 'Sarah',
  ownerName: 'Michael Johnson',
  accessLevel: 'full_view',
  invitationUrl: 'https://app.mylegacymade.com/invitations/abc123xyz456',
} satisfies InvitationImmediateViewEmailProps;

export default InvitationImmediateViewEmail;
