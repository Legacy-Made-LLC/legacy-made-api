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

interface InvitationUponPassingEmailProps {
  contactFirstName: string;
  ownerName: string;
  invitationUrl: string;
  /**
   * Dependent plans only: the person the owner manages the plan for. Access
   * begins after this person's passing, not the owner's. Omit for a self plan.
   */
  dependentSubject?: DependentPlanSubject;
}

export const InvitationUponPassingEmail = ({
  contactFirstName,
  ownerName,
  invitationUrl,
  dependentSubject,
}: InvitationUponPassingEmailProps) => {
  const title = dependentSubject
    ? `${ownerName} has chosen you as a trusted contact for ${dependentSubject.fullName}'s plan`
    : `${ownerName} has chosen you as a trusted contact`;

  return (
    <BaseEmail preview={title} heading={title}>
      <Text style={paragraph}>Hi {contactFirstName},</Text>
      {dependentSubject ? (
        <Text style={paragraph}>
          {ownerName} manages a Legacy Made plan for{' '}
          {dependentSubject.firstName} and has designated you as a trusted
          contact for it. When the time comes, after{' '}
          {dependentSubject.firstName}'s passing, you'll be given access to the
          information prepared for you.
        </Text>
      ) : (
        <Text style={paragraph}>
          {ownerName} has designated you as a trusted contact for their Legacy
          Made plan. When the time comes, you'll be given access to the
          information they've prepared for you.
        </Text>
      )}
      <Text style={paragraph}>
        Legacy Made helps people organize and share what matters most —
        important information, wishes, and personal messages — with the people
        they trust.
      </Text>
      <Text style={paragraph}>
        Whenever you're ready, you can acknowledge this invitation below. This
        will create your Legacy Made account and confirm you've received this
        designation.
      </Text>
      <Button style={buttonPrimary} href={invitationUrl}>
        Acknowledge Invitation
      </Button>
      <Text style={secondaryText}>
        Or copy and paste this URL into your browser:{' '}
        <Link href={invitationUrl} style={linkStyle}>
          {invitationUrl}
        </Link>
      </Text>
      <Text style={paragraph}>
        Thank you for being someone {ownerName} trusts.
      </Text>
    </BaseEmail>
  );
};

InvitationUponPassingEmail.PreviewProps = {
  contactFirstName: 'Sarah',
  ownerName: 'Michael Johnson',
  invitationUrl: 'https://app.mylegacymade.com/invitations/abc123xyz456',
} satisfies InvitationUponPassingEmailProps;

export default InvitationUponPassingEmail;
