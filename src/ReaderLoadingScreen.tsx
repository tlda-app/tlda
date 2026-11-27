export function ReaderLoadingScreen({ message = 'Loading document…' }: { message?: string }) {
  return (
    <div className="LoadingScreen" role="status">
      <img className="reader-loading-mark" src={`${import.meta.env.BASE_URL}tlda-mark.svg`} width={48} height={48} alt="" />
      <p>{message}</p>
    </div>
  )
}
