import Link from "next/link";

export default function NotFound() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-3 p-6 text-center">
      <h1 className="text-xl font-semibold text-gray-900">This page does not exist</h1>
      <p className="text-sm text-gray-500">The address may be mistyped, or the page was moved.</p>
      <Link href="/" className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700">
        Go to the dashboard
      </Link>
    </main>
  );
}
