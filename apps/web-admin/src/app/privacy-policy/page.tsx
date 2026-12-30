import type { Metadata } from "next";
import type { ReactNode } from "react";

// Public page (see middleware.ts): the App Store and Google Play listings link here.
// Keep it in step with what the Captain app really stores and sends.
const COMPANY = "A9";
const CONTACT_EMAIL = "nishant@withnishant.com";
const UPDATED = "29 December 2026";

export const metadata: Metadata = {
  title: "Privacy Policy — A9 Captain App",
  description: "What the A9 Captain App stores, where it goes and how to have it deleted.",
};

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-8 space-y-3">
      <h2 className="text-lg font-semibold">{title}</h2>
      {children}
    </section>
  );
}

export default function PrivacyPolicyPage() {
  return (
    <main className="mx-auto max-w-2xl px-5 py-12 text-base leading-relaxed">
      <h1 className="text-3xl font-bold">Privacy Policy</h1>
      <p className="mt-2 text-muted-foreground">A9 Captain App · Last updated {UPDATED}</p>

      <p className="mt-6">
        A9 Captain App is a work tool for restaurant staff. Waiters use it to take orders, send them to the
        kitchen, manage tables and record payments. It is provided by {COMPANY}. It is not meant for the
        general public or for children.
      </p>

      <Section title="What the app handles">
        <ul className="list-disc space-y-2 pl-5">
          <li><strong>Staff details:</strong> name, role and a staff ID, set up by the restaurant. The PIN is sent to the restaurant&apos;s server to sign in and is not saved on the phone.</li>
          <li><strong>Work records:</strong> orders, tables, kitchen tickets, notes and bills, with the name of the staff member who handled them.</li>
          <li><strong>Bookings:</strong> a guest&apos;s name, if staff enter one, with the time of the booking.</li>
          <li><strong>Payments:</strong> the amount, how it was paid and any reference staff type in. The app does not collect card numbers or bank details.</li>
          <li><strong>Connection details:</strong> the address of the restaurant&apos;s server and the phone&apos;s local network address, used only to connect to it.</li>
        </ul>
        <p>
          The app does not use your location, contacts, camera, microphone or photos. It has no advertising and
          no analytics or tracking tools.
        </p>
      </Section>

      <Section title="Where the information goes">
        <ul className="list-disc space-y-2 pl-5">
          <li><strong>On the phone:</strong> your sign-in, the current cart and orders waiting for a connection.</li>
          <li><strong>The restaurant&apos;s server:</strong> the app sends orders and other work records to the server the restaurant runs, usually over its own Wi-Fi.</li>
          <li><strong>The restaurant&apos;s management system:</strong> that server may copy these records to an online system the restaurant uses for reports and accounts, which runs on a cloud hosting provider.</li>
          <li><strong>App updates:</strong> the app checks for updates with Expo, the service that delivers them. Expo receives technical details such as the IP address, the type of device system and the app version.</li>
        </ul>
        <p>We do not sell this information or share it for advertising. It may be disclosed where the law requires it.</p>
      </Section>

      <Section title="Security">
        <p>
          Staff need a PIN to sign in, and access can be switched off by the restaurant at any time. Inside a
          restaurant, the app may talk to the local server over the restaurant&apos;s own network without encryption,
          so that network should be private and protected by a password.
        </p>
      </Section>

      <Section title="How long it is kept">
        <p>
          Information on the phone is removed when the app is deleted. The restaurant keeps orders, bills and
          staff records for as long as it needs them to run its business and meet tax and accounting laws.
        </p>
      </Section>

      <Section title="Your choices">
        <p>
          You can ask to see, correct or delete your information. Staff can ask their manager, and anyone can
          contact us below. Some records, such as bills, may have to be kept by law.
        </p>
      </Section>

      <Section title="Changes">
        <p>If this policy changes, the new version will be published on this page with a new date.</p>
      </Section>

      <Section title="Contact">
        <p>
          {COMPANY}
          {CONTACT_EMAIL && (
            <>
              <br />
              <a className="underline" href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>
            </>
          )}
        </p>
      </Section>
    </main>
  );
}
