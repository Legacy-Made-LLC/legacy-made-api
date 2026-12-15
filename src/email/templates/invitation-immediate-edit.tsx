import { Button, Link, Text } from '@react-email/components';
import * as React from 'react';
import { DependentPlanSubject } from '../../plans/plan-display';
import {
  BaseEmail,
  buttonPrimary,
  linkStyle,
  paragraph,
  secondaryText,
} from './base';

interface InvitationImmediateEditEmailProps {
  contactFirstName: string;
  ownerName: string;
  invitationUrl: string;
  /**
   * Dependent plans only: the person the owner manages the plan for.
   * Omit for a self plan.
   */
  dependentSubject?: DependentPlanSubject;
}

export const InvitationImmediateEditEmail = ({
  contactFirstName,
  ownerName,
  invitationUrl,
  dependentSubject,
}: InvitationImmediateEditEmailProps) => {
  return (
    <BaseEmail
      preview={
        dependentSubject
          ? `${ownerName} would like your help with ${dependentSubject.fullName}'s Legacy Made plan`
          : `${ownerName} would like your help with their Legacy Made plan`
      }
      heading={
        dependentSubject
          ? `${ownerName} would like your help with ${dependentSubject.fullName}'s plan`
          : `${ownerName} would like your help with their plan`
      }
    >
      <Text style={paragraph}>Hi {contactFirstName},</Text>
      {dependentSubject ? (
        <Text style={paragraph}>
          {ownerName} manages a Legacy Made plan for{' '}
          {dependentSubject.firstName} and has invited you to help manage it.
          You'll be able to add, update, and organize{' '}
          {dependentSubject.firstName}'s important information, wishes, and
          messages alongside {ownerName}.
        </Text>
      ) : (
        <Text style={paragraph}>
          {ownerName} has invited you to help manage their Legacy Made plan.
          You'll be able to add, update, and organize their important
          information, wishes, and messages alongside them.
        </Text>
      )}
      <Text style={paragraph}>
        Legacy Made helps people organize and share what matters most with the
        people they trust.
      </Text>
      <Text style={paragraph}>
        Whenever you're ready, click below to view the invitation and get
        started.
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

InvitationImmediateEditEmail.PreviewProps = {
  contactFirstName: 'Sarah',
  ownerName: 'Michael Johnson',
  invitationUrl: 'https://app.mylegacymade.com/invitations/abc123xyz456',
} satisfies InvitationImmediateEditEmailProps;

export default InvitationImmediateEditEmail;
