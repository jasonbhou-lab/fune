import React from "react";
import { Text, View } from "react-native";
import { ScrollScreen } from "../../components/ui";
import { colors, spacing, type } from "../../theme";

// Two facts a privacy policy legally has to state correctly that nothing in
// this codebase can supply: who the policy issuer actually is, and where to
// reach them. Left as visible placeholders rather than guessed at, so this
// reads as unfinished instead of quietly wrong.
const LEGAL_ENTITY = "[Legal entity operating The Final Choice — e.g. Example LLC]";
const CONTACT_EMAIL = "[privacy contact email]";
const MAILING_ADDRESS = "[business mailing address]";
const EFFECTIVE_DATE = "September 16, 2026";

// One paragraph per string; a bullet list is a nested array instead of a
// string. Kept as data rather than hand-nested JSX because a document this
// long is easier to proofread and re-order as a list of sections than as
// deeply nested <Text> trees.
const SECTIONS = [
  {
    h: "Information we collect",
    body: [
      "Account information. When you create an account, we collect your name, email address, and a password (which we never see in plain text — it's handled by our authentication provider, Supabase). If you sign in with Google instead, we receive the name, email address, and profile photo Google shares for sign-in. If you sign up as a provider, we also collect which organization you're requesting to join or represent.",
      "Requests you send to a provider. When you contact a provider through The Final Choice, we collect your first and last name, phone number and/or email address, your message, and what you're asking about. You explicitly confirm you'd like to be contacted before this is sent. This information is shared with the specific provider location you contacted — that's the point of the request — and is not shared with any other provider.",
      "Reviews. If you write a review, we store the rating, the written review, and the date. Your review is shown publicly with only your first name and last initial, never your full name, email, or phone number.",
      "Saved providers and comparisons. If you save a provider or build a saved comparison, we store that list against your account so it's there the next time you sign in.",
      "Communication preferences. We store the choices you make about receiving planning resources, provider offers, and updates, including if you ask not to be contacted at all.",
      "Search activity. We keep a record of searches — the category and general area searched — to understand how the site is used. This is not tied to your name, email, or account.",
      "Location. If you search by ZIP code, we use it to find and sort nearby providers. We don't collect precise device location.",
    ],
  },
  {
    h: "How we use your information",
    body: [
      "To operate the marketplace: creating your account, showing you search results, sending your enquiries to the provider you chose, and displaying your reviews and saved lists.",
      "To communicate with you about your account — confirming your email, letting you reset your password, and other account-related messages you can't opt out of while you have an account.",
      "To send planning resources, provider offers, or other updates, but only if you've opted in, and never if you've asked not to be contacted.",
      "To keep the platform working correctly and securely, including investigating misuse, abuse reports on reviews, and pricing accuracy reports.",
    ],
  },
  {
    h: "How we share your information",
    body: [
      "With the provider you contact. Your name and contact details from a request go to that specific provider so they can respond to you. We don't send your information to any provider you haven't reached out to.",
      "With service providers who run parts of this platform on our behalf: Supabase (our database and sign-in provider), Google (Google Maps, and Google Sign-In if you use it), and Vercel (our hosting provider). Each only receives what it needs to do its job, and Google's use of your information through its own products is governed by Google's own privacy policy, not this one.",
      "If required by law, or to protect the rights, safety, or property of our users or the public.",
      "We do not sell your personal information, and we don't share it with advertisers or data brokers.",
    ],
  },
  {
    h: "Cookies and local storage",
    body: [
      "We use your browser's or device's local storage to keep you signed in between visits. We don't use advertising cookies or third-party tracking pixels.",
    ],
  },
  {
    h: "How long we keep your information",
    body: [
      "We keep account information for as long as your account is active. Requests you've sent to providers, and reviews you've written, are kept as part of the historical record of the platform — a provider's rating, for example, depends on past reviews staying attached to their profile — unless you ask us to remove them.",
    ],
  },
  {
    h: "Your choices",
    body: [
      "You can update your communication preferences, including opting out of all non-essential contact, from Account → Communication preferences at any time.",
      "You can delete your own reviews yourself from within the app.",
      "For anything else — removing a saved provider or comparison, correcting your account information, requesting a copy of what we hold about you, or deleting your account entirely — contact us using the details below. Those aren't self-service yet, so these requests are handled by a person.",
    ],
  },
  {
    h: "Children's privacy",
    body: [
      "The Final Choice is not directed at children, and we don't knowingly collect information from anyone under 13. If you believe a child has given us information, contact us and we'll remove it.",
    ],
  },
  {
    h: "Security",
    body: [
      "We use industry-standard measures to protect your information, including encrypted connections and access controls that limit who inside our organization can see your data. No system is completely secure, but we take this seriously and act quickly on anything we identify.",
    ],
  },
  {
    h: "Changes to this policy",
    body: [
      "If we make material changes to this policy, we'll update the effective date above and, where appropriate, let you know directly.",
    ],
  },
];

function Paragraph({ children }) {
  return <Text style={{ fontSize: 14, lineHeight: 21, color: colors.muted, marginBottom: spacing.sm }}>{children}</Text>;
}

export default function PrivacyPolicyScreen() {
  return (
    <ScrollScreen contentStyle={{ flexGrow: 1 }}>
      <Text style={type.h2}>Privacy Policy</Text>
      <Text style={[type.caption, { marginTop: 4, marginBottom: spacing.lg }]}>Effective {EFFECTIVE_DATE}</Text>

      <Paragraph>
        This policy explains what information The Final Choice collects, how we use it, and the choices you have. It
        covers the app and website operated by {LEGAL_ENTITY} ("we," "us"). It doesn't cover the privacy practices of
        any funeral home, cemetery, attorney, or other provider you choose to contact through the platform — once your
        request reaches them, their own privacy practices apply.
      </Paragraph>

      {SECTIONS.map((section) => (
        <View key={section.h} style={{ marginTop: spacing.lg }}>
          <Text style={[type.h3, { marginBottom: spacing.sm }]}>{section.h}</Text>
          {section.body.map((p, i) => (
            <Paragraph key={i}>{p}</Paragraph>
          ))}
        </View>
      ))}

      <View style={{ marginTop: spacing.lg, marginBottom: spacing.xl }}>
        <Text style={[type.h3, { marginBottom: spacing.sm }]}>Contact us</Text>
        <Paragraph>
          Questions about this policy, or requests about your information, can be sent to {CONTACT_EMAIL}, or by mail
          to {MAILING_ADDRESS}.
        </Paragraph>
      </View>
    </ScrollScreen>
  );
}
